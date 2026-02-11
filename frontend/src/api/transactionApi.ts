import { TransactionData, RiskAnalysis, RiskSignal, BackendDecisionResponse } from '../state/transactionStore';

// Backend API configuration
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';

// Map backend intent types to frontend intent types
const mapIntentType = (intent: string): string => {
  const mapping: Record<string, string> = {
    'pay': 'purchase',
    'send': 'purchase',
    'refund': 'refund',
    'test': 'purchase',
  };
  return mapping[intent] || 'purchase';
};

// Map backend reason codes to frontend RiskSignal format
const mapReasonCodeToSignal = (reasonCode: string): RiskSignal | null => {
  const reasonCodeMap: Record<string, Omit<RiskSignal, 'id'>> = {
    'new_payee': {
      label: 'New payee detected',
      description: 'This is your first transaction with this recipient',
      icon: 'user-plus',
    },
    'amount_spike': {
      label: 'Amount higher than average',
      description: 'This amount is significantly above your typical transactions',
      icon: 'trending-up',
    },
    'unusual_timing': {
      label: 'Unusual transaction time',
      description: 'Transactions at this hour are less common',
      icon: 'clock',
    },
    'hesitation_detected': {
      label: 'Hesitation detected',
      description: 'Unusual delays or edits detected during transaction entry',
      icon: 'activity',
    },
    'high_velocity': {
      label: 'Multiple rapid transactions',
      description: 'You have made several transactions in quick succession',
      icon: 'zap',
    },
    'ml_anomaly_detected': {
      label: 'Anomaly detected',
      description: 'Machine learning model detected unusual patterns in this transaction',
      icon: 'alert-circle',
    },
    'intent_mismatch': {
      label: 'Intent mismatch',
      description: 'Transaction type does not match typical patterns',
      icon: 'alert-circle',
    },
    'warning_ignored': {
      label: 'Recent warnings ignored',
      description: 'You have proceeded with transactions after recent warnings',
      icon: 'alert-triangle',
    },
  };

  const signalData = reasonCodeMap[reasonCode];
  if (!signalData) return null;

  return {
    id: reasonCode,
    ...signalData,
  };
};

// Calculate delay seconds based on risk level and action
const calculateDelaySeconds = (riskLevel: string, action: string): number => {
  if (action === 'DELAY') {
    // High risk: 10 seconds base, scales with risk
    if (riskLevel === 'HIGH') return 10;
    if (riskLevel === 'MEDIUM') return 5;
  }
  return 0;
};

// Convert backend decision response to frontend RiskAnalysis
const convertBackendResponseToRiskAnalysis = (
  backendResponse: BackendDecisionResponse,
  transactionId: string
): RiskAnalysis => {
  // Map reason codes to signals
  const signals: RiskSignal[] = (backendResponse.reason_codes || [])
    .map(mapReasonCodeToSignal)
    .filter((signal): signal is RiskSignal => signal !== null);

  // Determine cooling off from action
  const coolingOff = backendResponse.action === 'DELAY';

  // Calculate delay seconds
  const delaySeconds = calculateDelaySeconds(
    backendResponse.risk_level,
    backendResponse.action
  );

  // Convert ML anomaly score (0-1) to risk score (0-100) for display
  // Backend risk_score is on 0-10 scale, convert to 0-100 for display
  const riskScore = backendResponse.risk_score || 0; // Keep as 0-10 scale

  return {
    riskScore,
    riskLevel: backendResponse.risk_level,
    signals,
    coolingOff,
    delaySeconds,
    anomalyScore: backendResponse.ml_anomaly_score || 0,
    transactionId,
    action: backendResponse.action,
    trustScore: backendResponse.trust_score || undefined,
  };
};

// Capture behavioral signals from transaction form
export interface BehavioralSignals {
  hesitation_time_ms?: number;
  amount_edit_count?: number;
  confirmation_delay_ms?: number;
  first_input_time?: number;
  last_edit_time?: number;
}

/**
 * Submit transaction intent to backend
 * Returns transaction_id for subsequent decision call
 */
export async function submitTransactionIntent(
  transaction: TransactionData,
  behavioralSignals: BehavioralSignals,
  userId: string // REQUIRED: Must be authenticated user ID from auth store
): Promise<{ transaction_id: string }> {
  try {
    const response = await fetch(`${API_BASE_URL}/transaction/intent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        user_id: userId,
        amount: parseFloat(transaction.amount),
        payee_id: transaction.payee,
        intent_type: mapIntentType(transaction.intent),
        behavioral_signals: behavioralSignals,
      }),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.error || `HTTP ${response.status}: ${response.statusText}`);
    }

    const data = await response.json();
    return { transaction_id: data.transaction_id };
  } catch (error) {
    console.error('Error submitting transaction intent:', error);
    // Re-throw to allow caller to handle degraded mode
    throw error;
  }
}

/**
 * Get risk decision from backend
 * Must be called after submitTransactionIntent
 */
export async function getRiskDecision(
  transactionId: string
): Promise<RiskAnalysis> {
  try {
    const response = await fetch(`${API_BASE_URL}/transaction/decision`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        transaction_id: transactionId,
      }),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.error || `HTTP ${response.status}: ${response.statusText}`);
    }

    const backendResponse: BackendDecisionResponse = await response.json();
    return convertBackendResponseToRiskAnalysis(backendResponse, transactionId);
  } catch (error) {
    console.error('Error getting risk decision:', error);

    // Degraded mode: Return safe MEDIUM risk fallback
    // UI remains calm and consistent even if backend is unavailable
    return {
      riskScore: 50,
      riskLevel: 'MEDIUM',
      signals: [{
        id: 'backend_unavailable',
        label: 'Backend unavailable',
        description: 'Risk analysis service is temporarily unavailable. Proceeding with caution.',
        icon: 'alert-circle',
      }],
      coolingOff: false,
      delaySeconds: 0,
      anomalyScore: 0.5,
      transactionId,
      action: 'WARN',
    };
  }
}

/**
 * Submit user feedback to backend
 */
export async function submitTransactionFeedback(
  transactionId: string,
  userAction: 'PROCEEDED' | 'CANCELLED',
  pin?: string
): Promise<{ success: boolean; status?: string; error?: string; attemptsRemaining?: number }> {
  try {
    const response = await fetch(`${API_BASE_URL}/transaction/feedback`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        transaction_id: transactionId,
        user_action: userAction,
        pin: pin, // Include PIN for verification
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      return {
        success: false,
        error: data.error || `HTTP ${response.status}: ${response.statusText}`,
        attemptsRemaining: data.attemptsRemaining
      };
    }

    return {
      success: true,
      status: data.status
    };
  } catch (error) {
    console.error('Error submitting feedback:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Legacy function for backward compatibility
 * Now uses real backend flow: intent → decision
 * Handles degraded mode if backend is unavailable
 */
export async function analyzeTransaction(
  transaction: TransactionData,
  behavioralSignals: BehavioralSignals,
  userId: string // REQUIRED: Must be authenticated user ID from auth store
): Promise<RiskAnalysis> {
  try {
    // Step 1: Submit intent
    const { transaction_id } = await submitTransactionIntent(transaction, behavioralSignals, userId);

    // Step 2: Get decision
    return await getRiskDecision(transaction_id);
  } catch (error) {
    // If intent submission fails, return degraded mode analysis
    console.warn('Backend unavailable, using degraded mode');
    return {
      riskScore: 50,
      riskLevel: 'MEDIUM',
      signals: [{
        id: 'backend_unavailable',
        label: 'Backend unavailable',
        description: 'Risk analysis service is temporarily unavailable. Proceeding with caution.',
        icon: 'alert-circle',
      }],
      coolingOff: false,
      delaySeconds: 0,
      anomalyScore: 0.5,
      transactionId: 'degraded_' + Date.now(),
      action: 'WARN',
    };
  }
}

/**
 * Execute transaction (after PIN confirmation)
 */
export async function executeTransaction(
  transactionId: string
): Promise<{ success: boolean; message: string }> {
  try {
    // Submit feedback that user proceeded
    await submitTransactionFeedback(transactionId, 'PROCEEDED');

    return {
      success: true,
      message: 'Transaction completed successfully',
    };
  } catch (error) {
    console.error('Error executing transaction:', error);
    return {
      success: false,
      message: 'Transaction execution failed',
    };
  }
}


/**
 * Fetch transaction history for a user
 */
export interface TransactionHistoryItem {
  id: string;
  payee: string;
  amount: number;
  date: Date;
  status: string;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  riskScore?: number;
  intent: string;
  action: string;
  reasonCodes?: string[];
  explanation?: string;
  categoryScores?: {
    payee?: number;
    amount?: number;
    urgency?: number;
    intent?: number;
    hesitation?: number;
    vulnerability?: number;
  };
  userAction?: string;
}

export interface TransactionHistoryResponse {
  success: boolean;
  transactions: TransactionHistoryItem[];
  pagination: {
    total: number;
    limit: number;
    skip: number;
    hasMore: boolean;
  };
}

export async function fetchTransactionHistory(
  userId: string,
  limit: number = 50,
  skip: number = 0
): Promise<TransactionHistoryResponse> {
  try {
    const response = await fetch(
      `${API_BASE_URL}/transaction/history/${userId}?limit=${limit}&skip=${skip}`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      }
    );

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.error || `HTTP ${response.status}: ${response.statusText}`);
    }

    const data = await response.json();

    // Convert date strings to Date objects
    const transactions = data.transactions.map((txn: any) => ({
      ...txn,
      date: new Date(txn.date)
    }));

    return {
      success: true,
      transactions,
      pagination: data.pagination
    };
  } catch (error) {
    console.error('Error fetching transaction history:', error);
    return {
      success: false,
      transactions: [],
      pagination: {
        total: 0,
        limit,
        skip,
        hasMore: false
      }
    };
  }
}
