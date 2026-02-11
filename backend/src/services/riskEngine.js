/**
 * riskEngine.js
 * 
 * HYBRID RISK SCORING ENGINE (Rule-Based + ML)
 * 
 * Combines 6 feature categories with ML anomaly detection for comprehensive risk assessment.
 * 
 * DESIGN PRINCIPLES:
 * 1. PERSONALIZED: Uses user baselines, not global thresholds
 * 2. COMPOSITE: 6 weighted categories + ML anomaly score
 * 3. EXPLAINABLE: Every risk decision has reason codes + explanation
 * 4. ACTIONABLE: Maps to 3 actions (ALLOW, WARN, DELAY)
 * 
 * HYBRID FORMULA:
 *   rule_score = Σ(category_score × category_weight) × (1 + vulnerability_amplification)
 *   ml_score = anomaly_score from Isolation Forest
 *   final_score = (rule_score × rule_weight) + (ml_score × ml_weight)
 *   
 * DEFAULT WEIGHTS:
 *   Rule-based: 60% (more explainable, trusted for new users)
 *   ML-based: 40% (learns patterns, better for established users)
 */

const { extractTransactionFeatures } = require('./featureExtractor');
const { extractFeaturesV1 } = require('../ml/featureExtractor');
const { infer } = require('../ml/inferenceService');
const User = require('../models/User');
const PayeeRelationship = require('../models/PayeeRelationship');

/**
 * Calculate composite risk score and risk level
 * 
 * @param {object} transactionData
 * @returns {object} {
 *   risk_level: 'LOW' | 'MEDIUM' | 'HIGH',
 *   risk_score: 0-10 (display scale),
 *   composite_score: 0-1 (internal scale),
 *   action: 'ALLOW' | 'WARN' | 'DELAY',
 *   reason_codes: [...],
 *   category_scores: { payee, amount, urgency, intent, hesitation, vulnerability },
 *   explanation: 'Human-readable reasons'
 * }
 */
async function calculateRiskLevel(transactionData) {
  const {
    user_id,
    amount,
    payee_id,
    intent_type,
    behavioral_signals = {}
  } = transactionData;

  // Extract all features
  const extracted = await extractTransactionFeatures(
    user_id,
    { amount, payee_id, intent_type },
    behavioral_signals
  );

  const { features, userProfile } = extracted;
  const reasons = [];
  const scores = {};

  // --- CATEGORY 1: PAYEE-BASED RISK (Weight: 0.25) ---
  // Question: Do I know this person?
  // Rationale: Paying to unknown recipients is a major scam indicator
  // Max Score: 1.0 | Typical Range: 0.0-0.8
  let payeeScore = 0;
  
  const currentAmount = features.amount.amount_value;
  const isNewUser = features.vulnerability.is_new_user;
  const isSmallAmount = currentAmount < 100;
  
  if (features.payee.is_new_payee) {
    // Reduce payee risk for small amounts - new users often test with small amounts
    if (isNewUser && isSmallAmount) {
      payeeScore += 0.15; // Reduced from 0.4 for small test transactions
      reasons.push('new_payee');
    } else if (isSmallAmount) {
      payeeScore += 0.2; // Reduced for small amounts
      reasons.push('new_payee');
    } else {
      payeeScore += 0.4; // Standard risk for larger amounts
      reasons.push('new_payee');
    }
  } else if (features.payee.payee_trust_score < 0.3) {
    payeeScore += 0.3;
    reasons.push('low_trust_payee');
  } else if (features.payee.payee_trust_score < 0.7) {
    payeeScore += 0.15;
    reasons.push('medium_trust_payee');
  }

  // New payee + individual + risky intent = extra risk (OLX/QR scams)
  // But only for amounts >= ₹500 (scammers rarely target very small amounts)
  if (features.payee.is_new_payee && features.payee.payee_is_individual && features.intent.is_risky_intent && currentAmount >= 500) {
    payeeScore = Math.min(payeeScore + 0.2, 1.0);
    reasons.push('new_individual_risky_intent');
  }

  scores.payee = Math.min(payeeScore, 1.0);

  // --- CATEGORY 2: AMOUNT-BASED RISK (Weight: 0.30) ---
  // Question: Is this amount too high for me?
  // Rationale: Amount deviations from personal baseline signal unusual behavior
  // Max Score: 1.0 | Typical Range: 0.0-0.7
  let amountScore = 0;

  // Variables already declared at top of function: currentAmount, isNewUser, isSmallAmount
  const totalTransactions = features.vulnerability.total_transactions;

  // SPECIAL CASE: Small amounts (< ₹100) for new users should have minimal amount risk
  // Rationale: New users testing with small amounts is normal behavior, not risky
  const isVerySmallAmount = currentAmount < 50;

  if (isNewUser && isVerySmallAmount) {
    // For new users sending < ₹50, amount risk should be near zero
    // This is normal "testing the waters" behavior
    amountScore = 0;
    // Don't add any amount-based risk reasons for very small amounts
  } else if (isNewUser && isSmallAmount) {
    // For new users sending ₹50-100, minimal amount risk
    amountScore = 0.05;
  } else if (totalTransactions < 5 && currentAmount < 500) {
    // For users with < 5 transactions sending < ₹500, low amount risk
    amountScore = 0.1;
  } else {
    // Standard amount risk calculation for established users or larger amounts
    
    // CRITICAL: For large amounts (≥ ₹5,000), apply aggressive base risk
    if (currentAmount >= 5000) {
      // Large amounts are inherently risky - start with base risk
      if (currentAmount >= 50000) {
        amountScore += 0.5; // ₹50,000+ = very high base risk
        reasons.push('very_large_amount');
      } else if (currentAmount >= 10000) {
        amountScore += 0.4; // ₹10,000-50,000 = high base risk
        reasons.push('large_amount');
      } else {
        amountScore += 0.3; // ₹5,000-10,000 = moderate base risk
        reasons.push('large_amount');
      }
    }
    
    // Check if this is the largest transaction ever (only flag if amount is significant)
    if (features.amount.is_largest_ever && currentAmount >= 1000) {
      amountScore += 0.35;
      reasons.push('largest_transaction_ever');
    }

    // Amount deviation from personal average (personalized risk)
    const amountRatio = features.amount.amount_vs_avg_ratio;
    
    // Only flag deviations if the absolute amount is significant (>= ₹500)
    if (currentAmount >= 500) {
      if (amountRatio > 10) {
        // 10x+ average = extreme spike
        amountScore += 0.5;
        reasons.push('extreme_amount_deviation');
      } else if (amountRatio > 5) {
        // 5-10x average = very high spike
        amountScore += 0.4;
        reasons.push('very_high_amount_spike');
      } else if (amountRatio > 3) {
        // 3-5x average = significant spike
        amountScore += 0.25;
        reasons.push('significant_amount_spike');
      } else if (amountRatio > 2) {
        // 2-3x average = moderate spike
        amountScore += 0.15;
        reasons.push('moderate_amount_spike');
      }
    }

    // Check if amount is near historical maximum (only for amounts >= ₹1000)
    if (features.amount.near_max && currentAmount >= 1000) {
      amountScore += 0.15;
      reasons.push('amount_near_max');
    }

    // Escalation detection: Check if recent transactions show increasing amounts
    // This is a scam pattern where fraudsters test with small amounts then escalate
    if (userProfile.context?.recent_transactions_count_24h >= 2) {
      const recentAvg = userProfile.context.recent_transactions_sum_24h / 
                       userProfile.context.recent_transactions_count_24h;
      
      // Only flag escalation if current amount is significant (>= ₹500)
      if (currentAmount >= 500 && currentAmount > recentAvg * 2) {
        amountScore += 0.2;
        reasons.push('amount_escalation_pattern');
      }
    }
  }

  scores.amount = Math.min(amountScore, 1.0);

  // --- CATEGORY 3: TIME & URGENCY RISK (Weight: 0.15) ---
  // Question: Why the rush? Is someone pressuring me?
  // Rationale: Scammers create artificial urgency; velocity patterns signal fraud
  // Max Score: 1.0 | Typical Range: 0.0-0.6
  let urgencyScore = 0;

  if (features.time_urgency.is_unusual_hour && userProfile.user_type !== 'HEAVY') {
    urgencyScore += 0.2;
    reasons.push('unusual_hour');
  }

  if (features.time_urgency.rapid_succession) {
    urgencyScore += 0.25;
    reasons.push('rapid_transaction_velocity');
  }

  if (features.time_urgency.confirmation_faster_than_baseline) {
    // User confirmed faster than usual = scam pressure (no time to think)
    urgencyScore += 0.15;
    reasons.push('rushed_confirmation');
  }

  scores.urgency = Math.min(urgencyScore, 1.0);

  // --- CATEGORY 4: INTENT-BASED RISK (Weight: 0.15) ---
  // Question: What am I sending money for?
  // Rationale: Certain intents (refunds, purchases) have higher scam rates
  // Max Score: 1.0 | Typical Range: 0.0-0.5
  let intentScore = 0;

  if (features.intent.intent_mismatch) {
    intentScore += 0.15;
    reasons.push('intent_mismatch');
  }

  if (features.intent.is_risky_intent) {
    intentScore += 0.1;
    reasons.push('risky_intent_type');
  }

  // New payee + refund intent = potential refund scam
  if (features.intent.is_refund && features.payee.is_new_payee) {
    intentScore += 0.2;
    reasons.push('refund_to_new_payee');
  }

  if (features.intent.intent_mismatch_count > 2) {
    intentScore += 0.15;
    reasons.push('intent_pattern_mismatch');
  }

  scores.intent = Math.min(intentScore, 1.0);

  // --- CATEGORY 5: HESITATION & CONFUSION RISK (Weight: 0.10) ---
  // Question: Am I hesitating? Does something feel off?
  // Rationale: User doubt (edits, delays) indicates internal alarm bells
  // Max Score: 1.0 | Typical Range: 0.0-0.4
  let hesitationScore = 0;

  if (features.hesitation.excessive_edits) {
    hesitationScore += 0.2;
    reasons.push('excessive_amount_edits');
  }

  if (features.hesitation.unusual_hesitation) {
    hesitationScore += 0.2;
    reasons.push('unusual_confirmation_delay');
  }

  scores.hesitation = Math.min(hesitationScore, 1.0);

  // --- CATEGORY 6: VULNERABILITY & AMPLIFICATION RISK (Weight: 0.10) ---
  // Question: Can I afford the loss? Am I being targeted because I'm vulnerable?
  // Rationale: Risk amplifies when user is new/inexperienced. Acts as force multiplier
  // Amplification: Composite score ×(1 + vulnerability_score × amplification_factor)
  // Max Score: 1.0 | Typical Range: 0.0-0.8
  let vulnerabilityScore = 0;

  // Variables already declared at top: currentAmount, isSmallAmount

  if (features.vulnerability.is_new_user) {
    // NEW users are more vulnerable to scams
    // But reduce vulnerability score for small test amounts (normal behavior)
    if (isSmallAmount) {
      vulnerabilityScore += 0.1; // Reduced from 0.3 for small amounts
      reasons.push('new_user');
    } else {
      vulnerabilityScore += 0.3; // Standard for larger amounts
      reasons.push('new_user');
    }
  } else if (features.vulnerability.is_low_experience) {
    // Low experience users (< 10 transactions) are also vulnerable
    if (isSmallAmount) {
      vulnerabilityScore += 0.15; // Reduced for small amounts
      reasons.push('low_experience_user');
    } else {
      vulnerabilityScore += 0.25; // Increased from 0.15 for larger amounts
      reasons.push('low_experience_user');
    }
  }

  if (features.vulnerability.cooling_off_enabled) {
    // Already in high-alert mode
    vulnerabilityScore += 0.1;
    reasons.push('cooling_off_active');
  }

  if (features.vulnerability.ignored_warnings_count > 1) {
    // User has previously ignored warnings = more susceptible
    vulnerabilityScore += 0.15;
    reasons.push('history_ignoring_warnings');
  }

  scores.vulnerability = Math.min(vulnerabilityScore, 1.0);

  // --- COMPOSITE RISK CALCULATION & AMPLIFICATION ---
  // Formula: Σ(category_score × weight) × (1 + vulnerability_score × amplification_factor)
  // This is personalized to each user - no fixed global thresholds
  // Single categories cannot dominate (max weight 0.30 = payee still only 30% of score)
  // Vulnerability acts as force multiplier (+50% per point of vulnerability) for new/inexperienced users
  const weights = {
    payee: 0.30,        // Payee trust is MOST critical (30%)
    amount: 0.30,       // Amount deviation is CRITICAL (30%)
    urgency: 0.15,      // Time pressure is a scam tactic (15%)
    intent: 0.10,       // Intent mismatches are suspicious (10%)
    hesitation: 0.05,   // Behavioral confusion (5%)
    vulnerability: 0.10 // User vulnerability amplifies risk (10%)
  };

  let compositeScore =
    (scores.payee * weights.payee) +
    (scores.amount * weights.amount) +
    (scores.urgency * weights.urgency) +
    (scores.intent * weights.intent) +
    (scores.hesitation * weights.hesitation) +
    (scores.vulnerability * weights.vulnerability);

  // Apply vulnerability amplification (vulnerable users get higher risk)
  // Vulnerability acts as a force multiplier, not a score itself
  // SPECIAL CASE: Increase amplification for large amounts (≥ ₹5,000)
  // Rationale: Large amounts to new payees by inexperienced users are extremely risky
  const vulnAmplification = scores.vulnerability; // Use the vulnerability score we just calculated
  // currentAmount already declared at top of function
  
  console.log(`[AMPLIFICATION] Composite before: ${compositeScore.toFixed(3)}, Vuln score: ${vulnAmplification.toFixed(3)}, Amount: ₹${currentAmount}`);
  
  if (currentAmount < 50) {
    // Minimal amplification for very small amounts
    compositeScore = Math.min(compositeScore * (1 + vulnAmplification * 0.1), 1.0);
  } else if (currentAmount < 200) {
    // Reduced amplification for small amounts
    compositeScore = Math.min(compositeScore * (1 + vulnAmplification * 0.25), 1.0);
  } else if (currentAmount >= 5000) {
    // AGGRESSIVE amplification for large amounts (≥ ₹5,000)
    // Large amounts are where scams cause the most damage
    compositeScore = Math.min(compositeScore * (1 + vulnAmplification * 0.8), 1.0);
  } else {
    // Standard amplification for normal amounts
    compositeScore = Math.min(compositeScore * (1 + vulnAmplification * 0.5), 1.0);
  }
  
  console.log(`[AMPLIFICATION] Composite after: ${compositeScore.toFixed(3)}, Factor: ${currentAmount >= 5000 ? 0.8 : (currentAmount >= 200 ? 0.5 : 0.25)}`);

  // --- ML ANOMALY DETECTION INTEGRATION ---
  // Run ML model inference to get anomaly score
  let mlAnomalyScore = 0;
  let mlTopFeatures = [];
  let mlWeight = 0.4; // 40% ML, 60% rules (default)
  let mlEnabled = false;

  try {
    // Get user and payee relationship for ML feature extraction
    const user = await User.findOne({ user_id });
    const payeeRelationship = await PayeeRelationship.findOne({ user_id, payee_id });

    // Extract ML features (v1 format)
    const mlFeatures = await extractFeaturesV1(
      { amount, payee_id, intent_type },
      user,
      payeeRelationship,
      behavioral_signals
    );

    // Run ML inference
    const mlResult = await infer(mlFeatures);
    mlAnomalyScore = mlResult.anomaly_score;
    mlTopFeatures = mlResult.top_contributing_features || [];
    mlEnabled = true;

    // Adjust ML weight based on user maturity AND transaction amount
    // IMPORTANT: ML model trained on synthetic data may not match real patterns
    // Use conservative ML weights until model is retrained on real data
    // 
    // Strategy:
    // - Very small amounts (< ₹50): 10% ML (rules dominate)
    // - Small amounts (< ₹200): 15% ML
    // - Large amounts (≥ ₹5,000): 10% ML (rules more reliable for high-stakes)
    // - New users: 15% ML (rules more explainable)
    // - Established users: 25% ML (can leverage pattern learning)
    
    if (currentAmount < 50) {
      mlWeight = 0.1; // Very small amounts: 90% rules, 10% ML
    } else if (currentAmount < 200) {
      mlWeight = 0.15; // Small amounts: 85% rules, 15% ML
    } else if (currentAmount >= 5000) {
      mlWeight = 0.1; // Large amounts: 90% rules, 10% ML (rules more reliable)
    } else if (features.vulnerability.is_new_user || features.vulnerability.total_transactions < 10) {
      mlWeight = 0.15; // New users: 85% rules, 15% ML
    } else if (features.vulnerability.total_transactions > 50) {
      mlWeight = 0.25; // Experienced users: 75% rules, 25% ML
    } else {
      mlWeight = 0.2; // Regular users: 80% rules, 20% ML
    }

    console.log(`[HYBRID] Rule score: ${compositeScore.toFixed(3)}, ML score: ${mlAnomalyScore.toFixed(3)}, ML weight: ${mlWeight}, Amount: ₹${currentAmount}`);
  } catch (error) {
    console.error('ML inference failed, falling back to rule-based only:', error.message);
    mlEnabled = false;
    mlWeight = 0; // Fall back to 100% rule-based
  }

  // --- HYBRID SCORE CALCULATION ---
  // Combine rule-based and ML scores
  const ruleWeight = 1 - mlWeight;
  let finalScore = compositeScore;

  if (mlEnabled) {
    // Cap ML anomaly score at 0.7 to prevent extreme values from dominating
    // (ML trained on synthetic data may give unrealistic scores)
    const cappedMLScore = Math.min(mlAnomalyScore, 0.7);
    
    finalScore = (compositeScore * ruleWeight) + (cappedMLScore * mlWeight);
    finalScore = Math.min(finalScore, 1.0);
    
    // Add ML-specific reasons if anomaly score is high
    if (mlAnomalyScore > 0.7) {
      reasons.push('ml_high_anomaly');
    } else if (mlAnomalyScore > 0.5) {
      reasons.push('ml_moderate_anomaly');
    }
    
    // Log if ML score was capped
    if (mlAnomalyScore > 0.7) {
      console.log(`[HYBRID] ML score capped: ${mlAnomalyScore.toFixed(3)} → 0.700`);
    }
  } else {
    finalScore = compositeScore; // Fall back to rule-based only
  }

  // Map score to risk level with adjusted thresholds
  // IMPORTANT: For large amounts (>= ₹5000), use VERY strict thresholds
  // Rationale: Large amounts to new payees are high-risk regardless of other factors
  let riskLevel;
  let riskScore; // 0-10 scale for display
  
  const isLargeAmount = currentAmount >= 5000;
  const isNewPayee = features.payee.is_new_payee;
  
  // VERY strict thresholds for large amounts to new payees
  if (isLargeAmount && isNewPayee) {
    // For ₹5,000+ to new payees, be VERY aggressive
    if (finalScore < 0.15) {
      riskLevel = 'LOW';
      riskScore = Math.round(finalScore * 10);
    } else if (finalScore < 0.35) {
      riskLevel = 'MEDIUM';
      riskScore = Math.round(finalScore * 10);
    } else {
      riskLevel = 'HIGH';
      riskScore = Math.round(finalScore * 10);
    }
  } else if (isLargeAmount) {
    // For ₹5,000+ to known payees, still be strict
    if (finalScore < 0.20) {
      riskLevel = 'LOW';
      riskScore = Math.round(finalScore * 10);
    } else if (finalScore < 0.40) {
      riskLevel = 'MEDIUM';
      riskScore = Math.round(finalScore * 10);
    } else {
      riskLevel = 'HIGH';
      riskScore = Math.round(finalScore * 10);
    }
  } else {
    // Standard thresholds for normal transactions
    if (finalScore < 0.25) {
      riskLevel = 'LOW';
      riskScore = Math.round(finalScore * 10);
    } else if (finalScore < 0.55) {
      riskLevel = 'MEDIUM';
      riskScore = Math.round(finalScore * 10);
    } else {
      riskLevel = 'HIGH';
      riskScore = Math.round(finalScore * 10);
    }
  }

  // Determine action
  let action;
  if (riskLevel === 'LOW') {
    action = 'ALLOW';
  } else if (riskLevel === 'MEDIUM') {
    action = 'WARN';
  } else {
    action = 'DELAY'; // HIGH: show strong alert + short delay
  }

  // Log final risk calculation for debugging
  console.log(`\n🎯 FINAL RISK CALCULATION for ₹${currentAmount}:`);
  console.log(`   Category Scores: Payee=${scores.payee.toFixed(2)}, Amount=${scores.amount.toFixed(2)}, Urgency=${scores.urgency.toFixed(2)}, Intent=${scores.intent.toFixed(2)}, Hesitation=${scores.hesitation.toFixed(2)}, Vuln=${scores.vulnerability.toFixed(2)}`);
  console.log(`   Composite (rule) score: ${compositeScore.toFixed(3)}`);
  console.log(`   ML anomaly score: ${mlAnomalyScore.toFixed(3)} (weight: ${mlWeight})`);
  console.log(`   Final hybrid score: ${finalScore.toFixed(3)}`);
  console.log(`   Risk level: ${riskLevel} (${riskScore}/10)`);
  console.log(`   Action: ${action}\n`);

  return {
    risk_level: riskLevel,
    risk_score: riskScore,
    composite_score: finalScore, // Hybrid score (rule + ML)
    rule_score: compositeScore, // Pure rule-based score
    ml_anomaly_score: mlAnomalyScore, // ML anomaly score
    ml_weight: mlWeight, // Weight given to ML
    ml_enabled: mlEnabled, // Whether ML was used
    ml_top_features: mlTopFeatures, // Top contributing features from ML
    action,
    reason_codes: [...new Set(reasons)], // Remove duplicates
    category_scores: scores,
    explanation: buildRiskExplanation(riskLevel, reasons, features)
  };
}

/**
 * Build human-readable explanation of risk factors.
 */
function buildRiskExplanation(riskLevel, reasons, features) {
  const explanations = {
    'new_payee': 'First transaction with this recipient',
    'low_trust_payee': 'Recipient has limited transaction history',
    'new_individual_risky_intent': 'New individual recipient + risky transaction type',
    'largest_transaction_ever': 'Largest amount you\'ve ever sent',
    'extreme_amount_deviation': 'Amount is 10x+ your typical transaction',
    'very_high_amount_spike': 'Amount is 5-10x your typical transaction',
    'extreme_amount_spike': 'Amount is 5x+ your typical transaction',
    'significant_amount_spike': 'Amount is 3x+ your typical transaction',
    'moderate_amount_spike': 'Amount is 2x+ your typical transaction',
    'amount_near_max': 'Amount approaching your maximum',
    'amount_escalation_pattern': 'Amount increasing rapidly across recent transactions',
    'unusual_hour': 'Transaction at unusual time for you',
    'rapid_transaction_velocity': 'Multiple transactions in short time',
    'rushed_confirmation': 'Confirmed faster than your usual pace',
    'intent_mismatch': 'Intent doesn\'t match your typical patterns',
    'risky_intent_type': 'Transaction type with higher scam association',
    'refund_to_new_payee': 'Refund to recipient you\'ve never paid before',
    'intent_pattern_mismatch': 'Significant deviation from intent history',
    'excessive_amount_edits': 'Edited amount multiple times',
    'unusual_confirmation_delay': 'Paused longer than usual before confirming',
    'new_user': 'You\'re new to this platform',
    'low_experience_user': 'Limited transaction history',
    'cooling_off_active': 'High-alert mode is enabled',
    'history_ignoring_warnings': 'You\'ve previously proceeded with flagged transactions',
    'ml_high_anomaly': 'AI detected highly unusual transaction pattern',
    'ml_moderate_anomaly': 'AI detected moderately unusual pattern'
  };

  return reasons
    .slice(0, 3) // Top 3 reasons
    .map(r => explanations[r] || r)
    .join('; ');
}

module.exports = {
  calculateRiskLevel
};
