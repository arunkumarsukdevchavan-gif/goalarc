const mongoose = require('mongoose');

const feedbackSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: [true, 'User is required']
  },
  goal: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Goal',
    default: null
  },
  suggestionType: {
    type: String,
    enum: ['saving_tip', 'expense_reduction', 'income_boost', 'timeline_adjustment', 'category_advice'],
    required: [true, 'Suggestion type is required']
  },
  category: {
    type: String,
    default: 'general',
    trim: true,
    lowercase: true
  },
  helpful: {
    type: Boolean,
    required: [true, 'Helpful flag is required']
  },
  rating: {
    type: Number,
    min: 1,
    max: 5,
    default: 3
  },
  impactEstimate: {
    type: Number,
    default: 0
  },
  notes: {
    type: String,
    trim: true,
    maxlength: [300, 'Notes cannot exceed 300 characters'],
    default: ''
  }
}, {
  timestamps: true
});

feedbackSchema.index({ user: 1, createdAt: -1 });
feedbackSchema.index({ user: 1, suggestionType: 1, createdAt: -1 });
feedbackSchema.index({ user: 1, category: 1, createdAt: -1 });

module.exports = mongoose.model('AISuggestionFeedback', feedbackSchema);
