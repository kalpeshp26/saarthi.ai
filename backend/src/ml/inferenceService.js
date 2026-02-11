/**
 * ML Inference Service
 * 
 * Provides anomaly detection using trained Isolation Forest model
 * Contract: docs/ML_CONTRACT_v1.md
 */

const { loadModel } = require('./training');

let cachedModel = null;
let cachedFeatureNames = null;

/**
 * Initialize ML model (load from disk or train)
 */
async function initializeModel() {
  if (!cachedModel) {
    const { model, featureNames } = await loadModel();
    cachedModel = model;
    cachedFeatureNames = featureNames;
  }
  return { model: cachedModel, featureNames: cachedFeatureNames };
}

/**
 * Run ML inference on feature vector
 * @param {Object} features - Feature vector object (v1 format)
 * @returns {Object} Inference result with anomaly score and top features
 */
async function infer(features) {
  try {
    const { model, featureNames } = await initializeModel();

    // Convert feature object to array in correct order
    const featureArray = featureNames.map(name => {
      const value = features[name];
      if (value === undefined || value === null) {
        throw new Error(`Missing required feature: ${name}`);
      }
      return typeof value === 'boolean' ? (value ? 1 : 0) : parseFloat(value);
    });

    // Get anomaly score
    const anomalyScore = model.predictAnomalyScore(featureArray);
    
    // Get top contributing features
    const topFeatures = model.getTopContributingFeatures(featureArray, featureNames);

    return {
      anomaly_score: Math.max(0, Math.min(1, parseFloat(anomalyScore.toFixed(4)))),
      top_contributing_features: topFeatures,
      feature_version: 'v1',
      model_version: 'v1.0.0'
    };
  } catch (error) {
    console.error('ML inference error:', error);
    throw error;
  }
}

/**
 * Validate feature vector against v1 contract
 */
function validateFeatureVector(features) {
  const requiredFeatures = [
    'amount_ratio', 'amount_zscore', 'is_new_payee', 'payee_trust_score',
    'payee_payment_count', 'txn_frequency_recent', 'velocity_spike',
    'time_deviation_score', 'is_unusual_hour', 'confirmation_time_ratio',
    'hesitation_score', 'amount_edit_count_ratio', 'intent_risk_score',
    'intent_direction_mismatch', 'user_maturity_flag', 'cooling_off_active',
    'recent_warning_ignored', 'device_change_flag', 'account_age_days',
    'transaction_count'
  ];

  const missing = requiredFeatures.filter(name => features[name] === undefined);
  if (missing.length > 0) {
    throw new Error(`Missing required features: ${missing.join(', ')}`);
  }

  return true;
}

module.exports = {
  infer,
  validateFeatureVector,
  initializeModel
};
