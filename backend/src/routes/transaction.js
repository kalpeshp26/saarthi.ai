const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const Transaction = require('../models/Transaction');
const User = require('../models/User');
const PayeeRelationship = require('../models/PayeeRelationship');
const { calculateRiskLevel } = require('../services/riskEngine');
const { extractTransactionFeatures } = require('../services/featureExtractor');
const { buildUserProfile, updateUserProfileAfterTransaction } = require('../services/behavioralProfile');
const { updatePayeeRelationship: updatePayeeRelationshipInService } = require('../services/payeeRelationshipService');
const { verifyPin, getRetryStatus } = require('../services/pinVerification');
const { 
  incrementVelocityCounter, 
  setDelayState, 
  removeDelayState 
} = require('../utils/redis');
const { sendNomineeAlert } = require('../utils/nomineeAlert');

/**
 * POST /transaction/intent
 * Submit transaction intent - Behavior-first ML-ready risk evaluation
 */
router.post('/intent', async (req, res) => {
  try {
    const { user_id, amount, payee_id, intent_type, behavioral_signals } = req.body;
    
    // Validate required fields
    if (!user_id || !amount || !payee_id || !intent_type) {
      return res.status(400).json({
        error: 'Missing required fields: user_id, amount, payee_id, intent_type'
      });
    }
    
    // Validate intent_type
    const validIntentTypes = ['refund', 'receive', 'purchase', 'support'];
    if (!validIntentTypes.includes(intent_type)) {
      return res.status(400).json({
        error: `Invalid intent_type. Must be one of: ${validIntentTypes.join(', ')}`
      });
    }
    
    // Generate transaction ID
    const transaction_id = uuidv4();
    
    // PHASE 1: Extract behavioral features (6 categories)
    let extracted;
    try {
      extracted = await extractTransactionFeatures(
        user_id,
        { amount, payee_id, intent_type },
        behavioral_signals || {}
      );
    } catch (error) {
      console.error('Feature extraction error:', error);
      return res.status(500).json({
        error: 'Feature extraction failed',
        message: error.message
      });
    }

    const { features, userProfile } = extracted;
    
    // PHASE 2: Calculate composite risk using 6-category engine
    const riskDecision = await calculateRiskLevel({
      user_id,
      amount,
      payee_id,
      intent_type,
      behavioral_signals: behavioral_signals || {}
    });
    
    // Increment velocity counter
    await incrementVelocityCounter(user_id);
    
    // PHASE 3: Create transaction record with all features & risk data
    const transaction = new Transaction({
      transaction_id,
      user_id,
      amount,
      payee_id,
      intent_type,
      
      // Risk evaluation
      risk_level: riskDecision.risk_level,
      action: riskDecision.action,
      reason_codes: riskDecision.reason_codes || [],
      explanation: riskDecision.explanation,
      risk_score: riskDecision.risk_score,
      
      // Category scores
      category_scores: riskDecision.category_scores || {},
      
      // Behavioral signals
      behavioral_signals: behavioral_signals || {},
      
      // Complete feature vector (for ML training)
      features_vector: features || {},
      
      // Metadata
      payment_status: 'INITIATED'
    });
    
    await transaction.save();
    
    // IMMEDIATE: Create/update payee relationship record
    // This ensures "new recipient" status is accurate for subsequent transactions
    try {
      let payeeRelationship = await PayeeRelationship.findOne({ user_id, payee_id });
      
      if (!payeeRelationship) {
        // Create new payee relationship
        payeeRelationship = new PayeeRelationship({
          user_id,
          payee_id,
          payee_name: payee_id, // Use payee_id as name for now
          total_transactions: 1,
          successful_transactions: 0, // Will be updated on feedback
          failed_transactions: 0,
          total_amount_sent: amount,
          avg_amount: amount,
          max_amount: amount,
          min_amount: amount,
          first_seen_date: new Date(),
          last_transaction_date: new Date(),
          trust_score: 0, // Start with 0, will increase with successful transactions
          is_new_payee: true,
          is_one_time: true,
          is_recurring: false
        });
        
        await payeeRelationship.save();
        console.log(`✅ Created new payee relationship: ${user_id} -> ${payee_id}`);
      } else {
        // Update existing relationship (increment transaction count)
        payeeRelationship.total_transactions += 1;
        payeeRelationship.last_transaction_date = new Date();
        
        // Update is_one_time and is_recurring flags
        payeeRelationship.is_one_time = payeeRelationship.total_transactions === 1;
        payeeRelationship.is_recurring = payeeRelationship.total_transactions >= 3;
        
        // Update is_new_payee based on days since first transaction AND transaction count
        const daysSinceFirst = Math.floor(
          (Date.now() - new Date(payeeRelationship.first_seen_date)) / (1000 * 60 * 60 * 24)
        );
        const successfulTxns = payeeRelationship.total_transactions - (payeeRelationship.failed_transactions || 0);
        
        // New if less than 30 days AND less than 3 successful transactions
        payeeRelationship.is_new_payee = daysSinceFirst < 30 && successfulTxns < 3;
        
        await payeeRelationship.save();
        console.log(`✅ Updated payee relationship: ${user_id} -> ${payee_id} (${payeeRelationship.total_transactions} transactions, is_new: ${payeeRelationship.is_new_payee})`);
      }
    } catch (error) {
      console.error('Error creating/updating payee relationship:', error);
      // Don't block transaction if this fails
    }
    
    // Send trusted contact alert IMMEDIATELY for MEDIUM/HIGH-risk transactions
    // This gives the trusted contact time to contact the user and potentially stop the transaction
    if (riskDecision.risk_level === 'MEDIUM' || riskDecision.risk_level === 'HIGH') {
      try {
        const user = await User.findOne({ user_id });
        if (user && user.nominee && user.nominee.enabled && user.nominee.verified) {
          // Check cooldown before sending alert (10 minutes default)
          const cooldownMs = 10 * 60 * 1000; // 10 minutes
          if (user.canSendNomineeAlert && user.canSendNomineeAlert(cooldownMs)) {
            console.log(`📱 Sending trusted contact alert for ${riskDecision.risk_level}-risk transaction ${transaction_id} (₹${amount})`);
            // Fire-and-forget trusted contact alert (don't block risk analysis response)
            sendNomineeAlert({
              nomineePhone: user.nominee.phone,
              nomineeName: user.nominee.name,
              userName: user.name || user.user_id || 'your contact',
              amount,
              payee_id
            }).then(() => {
              console.log(`✅ Trusted contact alert sent for ${riskDecision.risk_level}-risk transaction ${transaction_id}`);
              // Record alert sent for cooldown
              if (user.recordNomineeAlert) {
                user.recordNomineeAlert();
                user.save().catch(e => console.error('Failed to record trusted contact alert:', e));
              }
              transaction.nominee_alerted = true;
              transaction.save().catch(e => console.error('Failed to update nominee_alerted:', e));
            }).catch(err => {
              console.error('Trusted contact alert failed:', err);
            });
          } else {
            const lastAlert = user.nominee.last_nominee_alert_at;
            const elapsed = lastAlert ? Math.round((Date.now() - new Date(lastAlert).getTime()) / 1000) : 0;
            console.log(`⏳ Trusted contact alert skipped - cooldown active for user ${user_id} (last alert: ${elapsed}s ago, cooldown: ${cooldownMs/1000}s)`);
          }
        } else {
          console.log(`ℹ️ Trusted contact alert skipped - nominee not configured or not verified for user ${user_id}`);
        }
      } catch (err) {
        console.error('Error sending nominee alert:', err);
      }
    } else {
      console.log(`ℹ️ Trusted contact alert skipped - risk level is ${riskDecision.risk_level} (only MEDIUM/HIGH trigger alerts)`);
    }
    
    // Set delay state if HIGH risk
    if (riskDecision.action === 'DELAY') {
      await setDelayState(transaction_id, 600); // 10 minutes TTL
    }
    
    // Return risk decision to frontend
    res.status(200).json({
      transaction_id,
      status: 'RECEIVED',
      risk_level: riskDecision.risk_level,
      action: riskDecision.action,
      reason_codes: riskDecision.reason_codes,
      explanation: riskDecision.explanation,
      risk_score: riskDecision.risk_score
    });
    
  } catch (error) {
    console.error('Error in /transaction/intent:', error);
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
});

/**
 * POST /transaction/decision
 * Get risk decision for a transaction
 */
router.post('/decision', async (req, res) => {
  try {
    const { transaction_id } = req.body;
    
    if (!transaction_id) {
      return res.status(400).json({
        error: 'Missing required field: transaction_id'
      });
    }
    
    // Find transaction
    const transaction = await Transaction.findOne({ transaction_id });
    
    if (!transaction) {
      return res.status(404).json({
        error: 'Transaction not found'
      });
    }
    
    // Return risk decision with full ML scoring data
    res.status(200).json({
      risk_level: transaction.risk_level,
      action: transaction.action,
      reason_codes: transaction.reason_codes || [],
      risk_score: transaction.risk_score,
      ml_anomaly_score: transaction.ml_anomaly_score,
      ml_weight: transaction.ml_weight,
      rule_score: transaction.rule_score,
      user_vulnerability_adjustment: transaction.user_vulnerability_adjustment,
      ml_top_features: transaction.ml_top_features || [],
      feature_version: transaction.feature_version
    });
    
  } catch (error) {
    console.error('Error in /transaction/decision:', error);
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
});

/**
 * POST /transaction/feedback
 * Submit user feedback after PIN confirmation - Updates behavioral profile
 */
router.post('/feedback', async (req, res) => {
  try {
    const { transaction_id, user_action, user_notes, pin } = req.body;
    
    if (!transaction_id || !user_action) {
      return res.status(400).json({
        error: 'Missing required fields: transaction_id, user_action'
      });
    }
    
    // Validate user_action
    const validActions = ['PROCEEDED', 'CANCELLED'];
    if (!validActions.includes(user_action)) {
      return res.status(400).json({
        error: `Invalid user_action. Must be one of: ${validActions.join(', ')}`
      });
    }
    
    // Find transaction
    const transaction = await Transaction.findOne({ transaction_id });
    if (!transaction) {
      return res.status(404).json({
        error: 'Transaction not found'
      });
    }
    
    // Verify PIN if user proceeded
    if (user_action === 'PROCEEDED') {
      if (!pin) {
        return res.status(400).json({
          error: 'PIN required to proceed with transaction'
        });
      }
      
      const pinVerification = await verifyPin(transaction_id, transaction.user_id, pin);
      
      if (!pinVerification.valid) {
        return res.status(401).json({
          error: pinVerification.error,
          attemptsRemaining: pinVerification.attemptsRemaining,
          locked: pinVerification.locked
        });
      }
    }
    
    // Determine feedback type based on risk and action
    let feedback_type = 'CONFIRMED';
    if (transaction.action === 'WARN' && user_action === 'PROCEEDED') {
      feedback_type = 'WARNED_CONFIRMED';
    } else if (transaction.action === 'DELAY' && user_action === 'PROCEEDED') {
      feedback_type = 'DELAYED_CONFIRMED';
    }
    
    // Update transaction with user feedback
    transaction.user_feedback = {
      feedback_type,
      user_action,
      feedback_time: new Date(),
      user_notes: user_notes || null
    };
    
    transaction.payment_status = user_action === 'PROCEEDED' ? 'CONFIRMED' : 'CANCELLED';
    
    await transaction.save();
    
    // CRITICAL: Update behavioral profile ONLY if user proceeded
    if (user_action === 'PROCEEDED') {
      try {
        // Update behavioral baseline (EMA) with signals from this transaction
        const { updateBehavioralProfile } = require('../services/behavioralProfile');
        if (transaction.behavioral_signals) {
          await updateBehavioralProfile(transaction.user_id, transaction.behavioral_signals);
        }
        
        // Update user stats: avg amount, confirmation time, hesitation, transaction count
        await updateUserProfileAfterTransaction(
          transaction.user_id,
          transaction.amount,
          transaction.payee_id,
          transaction.intent_type,
          transaction.behavioral_signals
        );
        
        // Update payee relationship with full context
        // Determine if intent matched and if transaction was blocked
        const intentMatched = !transaction.reason_codes || 
                             !transaction.reason_codes.includes('intent_mismatch');
        const wasBlocked = transaction.action === 'DELAY' || transaction.action === 'WARN';
        
        await updatePayeeRelationshipInService(
          transaction.user_id,
          transaction.payee_id,
          {
            payee_name: transaction.payee_id, // You might want to lookup payee_name from DB
            amount: transaction.amount
          },
          user_action,
          intentMatched,
          wasBlocked
        );
      } catch (error) {
        console.error('Profile update error:', error);
        // Don't block payment if profile update fails
      }
    }
    
    // Remove delay state if it exists
    await removeDelayState(transaction_id);
    
    // Nominee alert logic (only for HIGH risk transactions that were PROCEEDED)
    if (user_action === 'PROCEEDED' && transaction.risk_level === 'HIGH') {
      try {
        const user = await User.findOne({ user_id: transaction.user_id });
        if (user && user.nominee && user.nominee.enabled && user.nominee.verified) {
          // Check cooldown before sending alert
          if (user.canSendNomineeAlert && user.canSendNomineeAlert()) {
            // Fire-and-forget nominee alert (don't block transaction)
            sendNomineeAlert({
              nomineePhone: user.nominee.phone,
              nomineeName: user.nominee.name,
              userName: user.user_id || 'your contact',
              amount: transaction.amount,
              payee_id: transaction.payee_id
            }).then(() => {
              // Record alert sent for cooldown
              if (user.recordNomineeAlert) {
                user.recordNomineeAlert();
                user.save().catch(e => console.error('Failed to record nominee alert:', e));
              }
              transaction.nominee_alerted = true;
              transaction.save().catch(e => console.error('Failed to update nominee_alerted:', e));
            }).catch(err => {
              console.error('Nominee alert failed:', err);
            });
          }
        }
      } catch (err) {
        console.error('Nominee alert error:', err);
        // Don't block payment
      }
    }
    
    // Return acknowledgment
    res.status(200).json({
      status: 'ACKNOWLEDGED',
      transaction_id,
      feedback_type: transaction.user_feedback.feedback_type
    });
    
  } catch (error) {
    console.error('Error in /transaction/feedback:', error);
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
});

/**
 * GET /transaction/pin-status/:transaction_id
 * Get PIN retry status for a transaction
 */
router.get('/pin-status/:transaction_id', async (req, res) => {
  try {
    const { transaction_id } = req.params;
    
    const status = getRetryStatus(transaction_id);
    
    res.json({
      transaction_id,
      ...status
    });
  } catch (error) {
    console.error('Error getting PIN status:', error);
    res.status(500).json({
      error: 'Failed to get PIN status'
    });
  }
});

/**
 * GET /transaction/history/:user_id
 * Get transaction history for a user
 */
router.get('/history/:user_id', async (req, res) => {
  try {
    const { user_id } = req.params;
    const { limit = 50, skip = 0 } = req.query;
    
    if (!user_id) {
      return res.status(400).json({
        error: 'Missing required parameter: user_id'
      });
    }
    
    // Fetch transactions for user, sorted by most recent
    const transactions = await Transaction.find({ user_id })
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip(parseInt(skip))
      .select({
        transaction_id: 1,
        payee_id: 1,
        amount: 1,
        intent_type: 1,
        risk_level: 1,
        risk_score: 1,
        action: 1,
        payment_status: 1,
        reason_codes: 1,
        explanation: 1,
        category_scores: 1,
        createdAt: 1,
        user_feedback: 1
      })
      .lean();
    
    // Get total count for pagination
    const totalCount = await Transaction.countDocuments({ user_id });
    
    // Format transactions for frontend
    const formattedTransactions = transactions.map(txn => ({
      id: txn.transaction_id,
      payee: txn.payee_id,
      amount: txn.amount,
      date: txn.createdAt,
      status: txn.payment_status || 'completed',
      riskLevel: txn.risk_level,
      riskScore: txn.risk_score,
      intent: txn.intent_type,
      action: txn.action,
      reasonCodes: txn.reason_codes || [],
      explanation: txn.explanation,
      categoryScores: txn.category_scores,
      userAction: txn.user_feedback?.user_action
    }));
    
    res.json({
      success: true,
      transactions: formattedTransactions,
      pagination: {
        total: totalCount,
        limit: parseInt(limit),
        skip: parseInt(skip),
        hasMore: parseInt(skip) + formattedTransactions.length < totalCount
      }
    });
    
  } catch (error) {
    console.error('Error fetching transaction history:', error);
    res.status(500).json({
      error: 'Failed to fetch transaction history',
      message: error.message
    });
  }
});

module.exports = router;

