const Goal = require('../models/Goal');
const Transaction = require('../models/Transaction');
const AISuggestionFeedback = require('../models/AISuggestionFeedback');
const https = require('https');

class AIService {
  constructor() {
    this.allowedSuggestionTypes = new Set([
      'saving_tip',
      'expense_reduction',
      'income_boost',
      'timeline_adjustment',
      'category_advice'
    ]);
    this.openLLM = {
      provider: process.env.OPEN_LLM_PROVIDER || 'huggingface',
      model: process.env.OPEN_LLM_MODEL || 'mistralai/Mistral-7B-Instruct-v0.2',
      apiToken: process.env.HF_API_TOKEN || '',
      timeoutMs: Number(process.env.OPEN_LLM_TIMEOUT_MS) || 35000,
      enabled: (process.env.OPEN_LLM_ENABLED || 'true').toLowerCase() === 'true'
    };
  }

  normalizeModelName(modelName) {
    const aliasMap = {
      'mistralai/Mistral-7B-Instruct': 'mistralai/Mistral-7B-Instruct-v0.2',
      'meta-llama/Llama-2-7b-chat': 'meta-llama/Llama-2-7b-chat-hf',
      'google/flan-t5-base': 'google/flan-t5-base'
    };

    return aliasMap[modelName] || modelName;
  }

  normalizeSuggestionType(type) {
    if (this.allowedSuggestionTypes.has(type)) return type;
    if (type === 'encouragement') return 'saving_tip';
    if (type === 'achievement') return 'category_advice';
    return 'saving_tip';
  }

  scorePriority(priority) {
    if (priority === 'high') return 3;
    if (priority === 'medium') return 2;
    return 1;
  }

  clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  addSuggestion(list, suggestion) {
    list.push({
      ...suggestion,
      type: this.normalizeSuggestionType(suggestion.type),
      impact: Number.isFinite(suggestion.impact) ? suggestion.impact : 0
    });
  }

  postJson(url, payload, headers = {}) {
    if (typeof fetch === 'function') {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.openLLM.timeoutMs);

      return fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...headers
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      })
        .then(async (res) => {
          clearTimeout(timeout);
          const text = await res.text();
          let json;
          try {
            json = JSON.parse(text);
          } catch (parseError) {
            throw new Error(`Open LLM returned non-JSON response: ${text.slice(0, 200)}`);
          }

          if (!res.ok) {
            const message = json?.error || `Open LLM request failed with status ${res.status}`;
            throw new Error(message);
          }

          return json;
        })
        .catch((error) => {
          clearTimeout(timeout);
          throw error;
        });
    }

    return new Promise((resolve, reject) => {
      const requestData = JSON.stringify(payload);
      const parsedUrl = new URL(url);

      const req = https.request(
        {
          hostname: parsedUrl.hostname,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(requestData),
            ...headers
          },
          timeout: this.openLLM.timeoutMs
        },
        (res) => {
          let raw = '';
          res.on('data', (chunk) => {
            raw += chunk;
          });
          res.on('end', () => {
            let json;
            try {
              json = JSON.parse(raw);
            } catch (parseError) {
              return reject(new Error(`Open LLM returned non-JSON response: ${raw.slice(0, 200)}`));
            }

            if (res.statusCode < 200 || res.statusCode >= 300) {
              return reject(new Error(json?.error || `Open LLM request failed with status ${res.statusCode}`));
            }

            return resolve(json);
          });
        }
      );

      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy(new Error('Open LLM request timed out'));
      });
      req.write(requestData);
      req.end();
    });
  }

  buildFinancialPrompt(goal, financialData, goalAnalysis, spendingPatterns, learningProfile) {
    const topSpending = spendingPatterns.slice(0, 4).map((row) => ({
      category: row.category,
      amount: Math.round(row.amount),
      percentage: Math.round(row.percentage)
    }));

    const preferredTypes = Object.entries(learningProfile.typeWeights || {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([type]) => type);

    const context = {
      goal: {
        name: goal.name,
        category: goal.category,
        targetAmount: goal.targetAmount,
        savedAmount: goal.savedAmount,
        remainingAmount: goal.remainingAmount,
        daysRemaining: goalAnalysis.daysRemaining,
        status: goalAnalysis.status
      },
      finance: {
        monthlyIncome: Math.round(financialData.monthlyIncome),
        monthlyExpenses: Math.round(financialData.monthlyExpenses),
        monthlySavings: Math.round(financialData.monthlySavings),
        savingsRate: Math.round(financialData.savingsRate),
        transactionCount: financialData.transactionCount
      },
      behavior: {
        topSpending,
        preferredSuggestionTypes: preferredTypes
      }
    };

    return [
      'You are a practical personal finance advisor.',
      'Create exactly 5 personalized suggestions.',
      'Tone must be natural, clear, and actionable, like a good coach.',
      'Focus on this user context only:',
      JSON.stringify(context, null, 2),
      'Rules:',
      '1) Each suggestion must be specific and include concrete monthly or weekly action.',
      '2) Do not use placeholders. Do not output markdown.',
      '3) Keep each suggestion under 45 words.',
      '4) Return strict JSON array only, no explanation text.',
      '5) Every item schema: {"suggestion":"string","type":"saving_tip|expense_reduction|income_boost|timeline_adjustment|category_advice","priority":"high|medium|low","impact":number}',
      '6) Do not include emojis.'
    ].join('\n');
  }

  extractJSONArray(text) {
    if (!text || typeof text !== 'string') return null;

    try {
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : null;
    } catch (error) {
      // Try to parse JSON array inside mixed text.
    }

    const start = text.indexOf('[');
    const end = text.lastIndexOf(']');
    if (start === -1 || end === -1 || end <= start) return null;

    const candidate = text.slice(start, end + 1);
    try {
      const parsed = JSON.parse(candidate);
      return Array.isArray(parsed) ? parsed : null;
    } catch (error) {
      return null;
    }
  }

  normalizeLLMSuggestions(rawSuggestions) {
    if (!Array.isArray(rawSuggestions)) return [];

    return rawSuggestions
      .map((item) => {
        const suggestion = typeof item?.suggestion === 'string' ? item.suggestion.trim() : '';
        if (!suggestion) return null;

        return {
          suggestion,
          type: this.normalizeSuggestionType(item.type),
          priority: ['high', 'medium', 'low'].includes(item.priority) ? item.priority : 'medium',
          impact: Number.isFinite(Number(item.impact)) ? Number(item.impact) : 0
        };
      })
      .filter(Boolean)
      .slice(0, 5);
  }

  async generateSuggestionsUsingOpenLLM(goal, financialData, goalAnalysis, spendingPatterns, learningProfile) {
    if (!this.openLLM.enabled) return [];
    if (this.openLLM.provider !== 'huggingface') return [];
    if (!this.openLLM.apiToken) return [];

    const model = this.normalizeModelName(this.openLLM.model);
    const prompt = this.buildFinancialPrompt(goal, financialData, goalAnalysis, spendingPatterns, learningProfile);

    try {
      const response = await this.postJson(
        `https://api-inference.huggingface.co/models/${model}`,
        {
          inputs: prompt,
          parameters: {
            max_new_tokens: 550,
            temperature: 0.35,
            top_p: 0.9,
            return_full_text: false
          },
          options: {
            wait_for_model: true,
            use_cache: false
          }
        },
        {
          Authorization: `Bearer ${this.openLLM.apiToken}`
        }
      );

      if (response?.error) {
        throw new Error(response.error);
      }

      let outputText = '';
      if (Array.isArray(response) && response.length > 0) {
        const first = response[0];
        outputText = first.generated_text || first.summary_text || first.translation_text || '';
      } else if (typeof response.generated_text === 'string') {
        outputText = response.generated_text;
      }

      const parsed = this.extractJSONArray(outputText);
      return this.normalizeLLMSuggestions(parsed);
    } catch (error) {
      console.warn('Open LLM suggestion generation failed, using fallback:', error.message);
      return [];
    }
  }

  rankSuggestionsWithLearning(suggestions, learningProfile, goal) {
    const goalCategory = (goal?.category || 'general').toLowerCase();
    const seen = new Set();

    return suggestions
      .filter((item) => {
        const message = (item?.suggestion || '').trim();
        if (!message || seen.has(message)) return false;
        seen.add(message);
        return true;
      })
      .map((item) => {
        const typeWeight = learningProfile.typeWeights[item.type] || 1;
        const categoryWeight = learningProfile.categoryWeights[goalCategory] || 1;
        const score =
          this.scorePriority(item.priority) * 1.3 +
          this.clamp((item.impact || 0) / 500, 0, 2) +
          (typeWeight - 1) * 2 +
          (categoryWeight - 1);

        return { ...item, score: Math.round(score * 100) / 100 };
      })
      .sort((a, b) => b.score - a.score);
  }

  async getUserLearningProfile(userId) {
    const lookbackDate = new Date();
    lookbackDate.setDate(lookbackDate.getDate() - 120);

    const [typeAgg, categoryAgg] = await Promise.all([
      AISuggestionFeedback.aggregate([
        { $match: { user: userId, createdAt: { $gte: lookbackDate } } },
        {
          $group: {
            _id: '$suggestionType',
            total: { $sum: 1 },
            helpfulCount: {
              $sum: { $cond: ['$helpful', 1, 0] }
            },
            avgRating: { $avg: '$rating' }
          }
        }
      ]),
      AISuggestionFeedback.aggregate([
        { $match: { user: userId, createdAt: { $gte: lookbackDate } } },
        {
          $group: {
            _id: '$category',
            total: { $sum: 1 },
            helpfulCount: {
              $sum: { $cond: ['$helpful', 1, 0] }
            }
          }
        }
      ])
    ]);

    const typeWeights = {};
    const categoryWeights = {};

    for (const row of typeAgg) {
      const helpfulRate = row.total > 0 ? row.helpfulCount / row.total : 0.5;
      const ratingBoost = ((row.avgRating || 3) - 3) / 2;
      const confidence = Math.min(1, row.total / 8);
      const rawWeight = 1 + ((helpfulRate - 0.5) * 0.8 + ratingBoost * 0.4) * confidence;
      typeWeights[row._id] = this.clamp(rawWeight, 0.6, 1.8);
    }

    for (const row of categoryAgg) {
      const helpfulRate = row.total > 0 ? row.helpfulCount / row.total : 0.5;
      const confidence = Math.min(1, row.total / 6);
      const rawWeight = 1 + (helpfulRate - 0.5) * 0.6 * confidence;
      categoryWeights[row._id || 'general'] = this.clamp(rawWeight, 0.7, 1.5);
    }

    return {
      sampleSize: typeAgg.reduce((sum, row) => sum + row.total, 0),
      typeWeights,
      categoryWeights
    };
  }

  async recordSuggestionFeedback(userId, payload) {
    const suggestionType = this.normalizeSuggestionType(payload.suggestionType);
    const rating = Number(payload.rating);
    const parsedRating = Number.isFinite(rating) ? this.clamp(Math.round(rating), 1, 5) : 3;
    const helpful = typeof payload.helpful === 'boolean' ? payload.helpful : parsedRating >= 4;

    const feedback = await AISuggestionFeedback.create({
      user: userId,
      goal: payload.goalId || null,
      suggestionType,
      category: (payload.category || 'general').toLowerCase(),
      helpful,
      rating: parsedRating,
      impactEstimate: Number(payload.impactEstimate) || 0,
      notes: payload.notes || ''
    });

    const learningProfile = await this.getUserLearningProfile(userId);

    return {
      feedback,
      learningProfile
    };
  }

  // Main AI analysis function for a specific goal
  async analyzeGoalAndGenerateSuggestions(userId, goalId) {
    try {
      const goal = await Goal.findOne({ _id: goalId, user: userId });
      if (!goal) {
        throw new Error('Goal not found');
      }
      
      // Get user's financial data
      const financialData = await this.getUserFinancialData(userId);
      const goalAnalysis = this.analyzeGoalProgress(goal);
      const spendingPatterns = await this.analyzeSpendingPatterns(userId);
      const learningProfile = await this.getUserLearningProfile(userId);

      // Generate suggestions using open LLM first, then fallback to rule-based suggestions.
      const llmSuggestions = await this.generateSuggestionsUsingOpenLLM(
        goal,
        financialData,
        goalAnalysis,
        spendingPatterns,
        learningProfile
      );
      const fallbackSuggestions = this.generateSmartSuggestions(
        goal,
        financialData,
        goalAnalysis,
        spendingPatterns,
        learningProfile
      );
      const suggestions = this.rankSuggestionsWithLearning(
        [...llmSuggestions, ...fallbackSuggestions],
        learningProfile,
        goal
      ).slice(0, 5);
      
      // Save suggestions to goal
      goal.aiSuggestions = suggestions.map(suggestion => ({
        ...suggestion,
        isRead: false,
        createdAt: new Date()
      }));
      
      await goal.save();
      
      return {
        goalAnalysis,
        suggestions,
        financialSnapshot: financialData,
        learningProfile,
        modelInfo: {
          provider: this.openLLM.provider,
          model: this.normalizeModelName(this.openLLM.model),
          usedOpenLLM: llmSuggestions.length > 0
        }
      };
    } catch (error) {
      console.error('AI Analysis Error:', error);
      throw error;
    }
  }
  
  // Get user's financial overview
  async getUserFinancialData(userId) {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    
    const transactions = await Transaction.find({
      user: userId,
      date: { $gte: thirtyDaysAgo }
    }).sort({ date: -1 });
    
    const income = transactions
      .filter(t => t.type === 'income')
      .reduce((sum, t) => sum + t.amount, 0);
    
    const expenses = transactions
      .filter(t => t.type === 'expense')
      .reduce((sum, t) => sum + t.amount, 0);
    
    const monthlySavings = income - expenses;
    
    return {
      monthlyIncome: income,
      monthlyExpenses: expenses,
      monthlySavings,
      savingsRate: income > 0 ? (monthlySavings / income) * 100 : 0,
      transactionCount: transactions.length
    };
  }
  
  // Analyze goal progress and status
  analyzeGoalProgress(goal) {
    const today = new Date();
    const targetDate = new Date(goal.targetDate);
    const startDate = new Date(goal.startDate);
    
    const totalDays = Math.ceil((targetDate - startDate) / (1000 * 60 * 60 * 24));
    const daysPassed = Math.ceil((today - startDate) / (1000 * 60 * 60 * 24));
    const daysRemaining = Math.ceil((targetDate - today) / (1000 * 60 * 60 * 24));
    
    const expectedProgress = Math.max(0, Math.min(100, (daysPassed / totalDays) * 100));
    const actualProgress = (goal.savedAmount / goal.targetAmount) * 100;
    const progressDifference = actualProgress - expectedProgress;
    
    const requiredMonthlySavings = goal.remainingAmount / Math.max(1, daysRemaining / 30.44);
    const currentSavingsRate = daysPassed > 0 ? (goal.savedAmount / (daysPassed / 30.44)) : 0;
    
    let status;
    if (actualProgress >= 100) {
      status = 'completed';
    } else if (progressDifference >= 10) {
      status = 'ahead';
    } else if (progressDifference >= -10) {
      status = 'on_track';
    } else if (daysRemaining > 0) {
      status = 'behind';
    } else {
      status = 'overdue';
    }
    
    return {
      status,
      progressPercentage: Math.round(actualProgress * 100) / 100,
      expectedProgress: Math.round(expectedProgress * 100) / 100,
      progressDifference: Math.round(progressDifference * 100) / 100,
      daysRemaining: Math.max(0, daysRemaining),
      requiredMonthlySavings: Math.round(requiredMonthlySavings * 100) / 100,
      currentSavingsRate: Math.round(currentSavingsRate * 100) / 100,
      isAchievable: requiredMonthlySavings > 0 && daysRemaining > 0
    };
  }
  
  // Analyze user's spending patterns
  async analyzeSpendingPatterns(userId) {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    
    const expenseCategories = await Transaction.aggregate([
      {
        $match: {
          user: userId,
          type: 'expense',
          date: { $gte: thirtyDaysAgo }
        }
      },
      {
        $group: {
          _id: '$category',
          total: { $sum: '$amount' },
          count: { $sum: 1 },
          avgAmount: { $avg: '$amount' }
        }
      },
      { $sort: { total: -1 } }
    ]);
    
    const totalExpenses = expenseCategories.reduce((sum, cat) => sum + cat.total, 0);
    
    return expenseCategories.map(category => ({
      category: category._id,
      amount: category.total,
      percentage: totalExpenses > 0 ? (category.total / totalExpenses) * 100 : 0,
      frequency: category.count,
      avgAmount: category.avgAmount
    }));
  }
  
  // Generate smart AI suggestions based on analysis
  generateSmartSuggestions(goal, financialData, goalAnalysis, spendingPatterns, learningProfile = { typeWeights: {}, categoryWeights: {} }) {
    const suggestions = [];
    
    // Goal status based suggestions
    switch (goalAnalysis.status) {
      case 'completed':
        this.addSuggestion(suggestions, {
          suggestion: `🎉 Congratulations! You've achieved your ${goal.name} goal. Consider setting a new financial target to maintain your saving momentum.`,
          type: 'achievement',
          priority: 'high',
          impact: 0
        });
        break;
        
      case 'ahead':
        this.addSuggestion(suggestions, {
          suggestion: `🚀 Excellent progress! You're ahead of schedule for your ${goal.name} goal. You might complete this ${Math.ceil(goalAnalysis.progressDifference / 10)} month(s) early.`,
          type: 'encouragement',
          priority: 'medium',
          impact: 0
        });
        break;
        
      case 'on_track':
        this.addSuggestion(suggestions, {
          suggestion: `✅ You're on track to achieve your ${goal.name} goal on time! Keep up the consistent savings of $${goalAnalysis.currentSavingsRate.toFixed(0)} per month.`,
          type: 'encouragement',
          priority: 'medium',
          impact: 0
        });
        break;
        
      case 'behind':
        const additionalNeeded = goalAnalysis.requiredMonthlySavings - goalAnalysis.currentSavingsRate;
        this.addSuggestion(suggestions, {
          suggestion: `⚠️ You need to increase savings by $${additionalNeeded.toFixed(0)} per month to achieve your ${goal.name} goal on time.`,
          type: 'saving_tip',
          priority: 'high',
          impact: additionalNeeded
        });
        break;
        
      case 'overdue':
        this.addSuggestion(suggestions, {
          suggestion: `📅 Your ${goal.name} goal is overdue. Consider extending the deadline or increasing savings to $${goalAnalysis.requiredMonthlySavings.toFixed(0)} per month.`,
          type: 'timeline_adjustment',
          priority: 'high',
          impact: goalAnalysis.requiredMonthlySavings
        });
        break;
    }
    
    // Spending pattern analysis suggestions
    if (spendingPatterns.length > 0) {
      const topExpenseCategory = spendingPatterns[0];
      
      if (topExpenseCategory.percentage > 30) {
        this.addSuggestion(suggestions, {
          suggestion: `💰 Your ${topExpenseCategory.category} expenses account for ${topExpenseCategory.percentage.toFixed(0)}% of your spending. Reducing this by 20% could save $${(topExpenseCategory.amount * 0.2).toFixed(0)} monthly.`,
          type: 'expense_reduction',
          priority: 'medium',
          impact: topExpenseCategory.amount * 0.2
        });
      }
      
      // Suggest specific category optimizations
      const categoryAdvice = this.getCategorySpecificAdvice(topExpenseCategory.category, topExpenseCategory.amount);
      if (categoryAdvice) {
        this.addSuggestion(suggestions, categoryAdvice);
      }
    }
    
    // Savings rate suggestions
    if (financialData.savingsRate < 10) {
      this.addSuggestion(suggestions, {
        suggestion: `📊 Your current savings rate is ${financialData.savingsRate.toFixed(0)}%. Consider aiming for at least 20% to build financial security faster.`,
        type: 'saving_tip',
        priority: 'medium',
        impact: financialData.monthlyIncome * 0.1
      });
    } else if (financialData.savingsRate > 30) {
      this.addSuggestion(suggestions, {
        suggestion: `🌟 Outstanding! You're saving ${financialData.savingsRate.toFixed(0)}% of your income. You could achieve financial goals faster than expected.`,
        type: 'encouragement',
        priority: 'low',
        impact: 0
      });
    }
    
    // Goal-specific suggestions based on category
    const goalCategoryAdvice = this.getGoalCategoryAdvice(goal);
    if (goalCategoryAdvice) {
      this.addSuggestion(suggestions, goalCategoryAdvice);
    }
    
    // Timeline-based suggestions
    if (goalAnalysis.daysRemaining < 30 && goalAnalysis.progressPercentage < 80) {
      this.addSuggestion(suggestions, {
        suggestion: `⏰ With less than 30 days remaining, consider a final push to reach your ${goal.name} goal. You need $${goalAnalysis.requiredMonthlySavings.toFixed(0)} more.`,
        type: 'timeline_adjustment',
        priority: 'high',
        impact: goalAnalysis.requiredMonthlySavings
      });
    }
    
    return this.rankSuggestionsWithLearning(suggestions, learningProfile, goal).slice(0, 5); // Limit to top 5 suggestions
  }
  
  // Get category-specific spending advice
  getCategorySpecificAdvice(category, amount) {
    const advice = {
      'food': {
        suggestion: `🍽️ Food expenses are high at $${amount.toFixed(0)}/month. Try meal planning, cooking at home more often, or using grocery coupons to save 15-25%.`,
        type: 'expense_reduction',
        impact: amount * 0.2
      },
      'entertainment': {
        suggestion: `🎬 Entertainment spending is $${amount.toFixed(0)}/month. Consider free activities, streaming instead of theaters, or group discounts to save 30%.`,
        type: 'expense_reduction',
        impact: amount * 0.3
      },
      'shopping': {
        suggestion: `🛍️ Shopping expenses are $${amount.toFixed(0)}/month. Create a shopping list, wait 24 hours before purchases, or look for sales to reduce spending.`,
        type: 'expense_reduction',
        impact: amount * 0.25
      },
      'transportation': {
        suggestion: `🚗 Transportation costs $${amount.toFixed(0)}/month. Consider carpooling, public transport, or walking when possible to save money.`,
        type: 'expense_reduction',
        impact: amount * 0.15
      }
    };
    
    const categoryAdvice = advice[category];
    if (categoryAdvice) {
      return {
        ...categoryAdvice,
        priority: 'medium'
      };
    }
    
    return null;
  }
  
  // Get goal category-specific advice
  getGoalCategoryAdvice(goal) {
    const advice = {
      'electronics': {
        suggestion: `📱 For electronics like ${goal.name}, consider buying during sales seasons (Black Friday, end of year) or refurbished options to save 20-40%.`,
        type: 'category_advice',
        priority: 'low',
        impact: goal.targetAmount * 0.3
      },
      'travel': {
        suggestion: `✈️ For travel goals like ${goal.name}, book in advance, use travel rewards, or consider off-season travel to reduce costs by 25-50%.`,
        type: 'category_advice',
        priority: 'low',
        impact: goal.targetAmount * 0.25
      },
      'education': {
        suggestion: `🎓 For education expenses, look for scholarships, online alternatives, or employer tuition assistance programs.`,
        type: 'category_advice',
        priority: 'medium',
        impact: goal.targetAmount * 0.2
      },
      'emergency_fund': {
        suggestion: `🛡️ Emergency funds are crucial! Aim for 3-6 months of expenses. Consider high-yield savings accounts for better returns.`,
        type: 'category_advice',
        priority: 'high',
        impact: 0
      }
    };
    
    return advice[goal.category] || null;
  }
  
  // Get all AI suggestions for a user's active goals
  async getAllGoalSuggestions(userId) {
    const activeGoals = await Goal.find({ user: userId, status: 'active' });
    const suggestions = [];
    
    for (const goal of activeGoals) {
      const analysis = await this.analyzeGoalAndGenerateSuggestions(userId, goal._id);
      suggestions.push({
        goalId: goal._id,
        goalName: goal.name,
        analysis: analysis.goalAnalysis,
        suggestions: analysis.suggestions
      });
    }
    
    return suggestions;
  }

  async getLearningSummary(userId) {
    const [learningProfile, recentFeedback] = await Promise.all([
      this.getUserLearningProfile(userId),
      AISuggestionFeedback.find({ user: userId })
        .sort({ createdAt: -1 })
        .limit(20)
        .select('suggestionType category helpful rating createdAt')
    ]);

    return {
      learningProfile,
      recentFeedback
    };
  }
}

module.exports = new AIService();