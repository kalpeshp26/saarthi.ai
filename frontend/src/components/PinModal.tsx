import { useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { useTransactionStore } from '../state/transactionStore';
import { SaarthiLogo } from './logo/SaarthiLogo';
import { backdropVariants, modalVariants } from '../animations/page.motion';
import { Lock } from 'lucide-react';

interface PinModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (pin: string) => void;
}

export function PinModal({ isOpen, onClose, onSubmit }: PinModalProps) {
  const { riskAnalysis } = useTransactionStore();
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');

  // Use backend risk_level (source of truth)
  const riskLevel = riskAnalysis?.riskLevel || 'LOW';
  const maxLength = 4;
  const CORRECT_PIN = '1234'; // Demo PIN - in real system this would be validated by backend

  const handleKeyPress = (key: string) => {
    setError(''); // Clear error on new input
    
    if (key === 'delete') {
      setPin((prev) => prev.slice(0, -1));
    } else if (pin.length < maxLength) {
      setPin((prev) => prev + key);
    }
  };

  const handleSubmit = () => {
    if (pin.length === maxLength) {
      if (pin === CORRECT_PIN) {
        onSubmit(pin);
        setPin(''); // Clear PIN after successful submission
        setError('');
      } else {
        setError('Incorrect PIN. Try again.');
        setPin(''); // Clear PIN for retry
      }
    }
  };

  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'delete', '0', 'submit'];

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          {/* Backdrop */}
          <motion.div
            className="fixed inset-0 z-50 bg-black/60"
            variants={backdropVariants}
            initial="hidden"
            animate="visible"
            exit="exit"
            onClick={onClose}
            style={{
              backdropFilter: 'blur(12px)',
            }}
          />

          {/* Modal */}
          <motion.div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 pointer-events-none"
            initial="hidden"
            animate="visible"
            exit="exit"
          >
            <motion.div
              className="w-full max-w-md glass rounded-2xl p-8 pointer-events-auto"
              variants={modalVariants}
              onClick={(e) => e.stopPropagation()}
            >
              {/* Faint logo in background */}
              <div className="absolute top-8 left-1/2 -translate-x-1/2 opacity-10">
                <SaarthiLogo mode="idle" size={120} showText={false} />
              </div>

              {/* Content */}
              <div className="relative space-y-6">
                {/* Header */}
                <div className="text-center space-y-3">
                  <div className="flex justify-center mb-2">
                    <div className="w-16 h-16 rounded-full bg-blue-500/10 flex items-center justify-center">
                      <Lock className="w-8 h-8 text-blue-400" />
                    </div>
                  </div>
                  <h3 className="text-xl tracking-wide font-medium">Verify Transaction</h3>
                  <p className="text-sm text-blue-300/70 tracking-wide">
                    Enter your 4-digit PIN to authorize this payment
                  </p>
                </div>

                {/* PIN dots */}
                <div className="flex justify-center gap-3 py-4">
                  {Array.from({ length: maxLength }).map((_, index) => (
                    <motion.div
                      key={index}
                      className="w-3 h-3 rounded-full border-2"
                      initial={{ scale: 0.8, opacity: 0.5 }}
                      animate={index < pin.length ? {
                        scale: 1,
                        opacity: 1,
                        borderColor: '#3b82f6',
                        backgroundColor: '#3b82f6',
                        transition: {
                          delay: index * 0.05,
                          duration: 0.2,
                        }
                      } : {
                        scale: 0.8,
                        opacity: 0.5,
                        borderColor: '#3b82f680',
                        backgroundColor: 'transparent',
                      }}
                    />
                  ))}
                </div>

                {/* Error message */}
                <AnimatePresence>
                  {error && (
                    <motion.div
                      className="text-center text-sm text-red-400 bg-red-500/10 rounded-lg py-2 px-4"
                      initial={{ opacity: 0, y: -10 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -10 }}
                    >
                      {error}
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* PIN pad */}
                <div className="grid grid-cols-3 gap-2">
                  {keys.map((key) => {
                    const isDelete = key === 'delete';
                    const isSubmit = key === 'submit';
                    const isDisabled = (isSubmit && pin.length !== maxLength) || (isDelete && pin.length === 0);

                    if (isSubmit) {
                      return (
                        <motion.button
                          key={key}
                          onClick={handleSubmit}
                          disabled={isDisabled}
                          className="col-span-3 py-3 rounded-lg bg-blue-500/20 hover:bg-blue-500/30 text-blue-400 font-medium tracking-wide transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                          whileHover={!isDisabled ? { scale: 1.02 } : {}}
                          whileTap={!isDisabled ? { scale: 0.98 } : {}}
                        >
                          Confirm Payment
                        </motion.button>
                      );
                    }

                    return (
                      <motion.button
                        key={key}
                        onClick={() => handleKeyPress(key)}
                        disabled={isDisabled}
                        className="aspect-square rounded-lg glass-light flex items-center justify-center text-lg font-medium tracking-wide transition-colors disabled:opacity-30 disabled:cursor-not-allowed hover:bg-blue-500/10"
                        whileHover={!isDisabled ? { scale: 1.05 } : {}}
                        whileTap={!isDisabled ? { scale: 0.95 } : {}}
                      >
                        {isDelete ? '⌫' : key}
                      </motion.button>
                    );
                  })}
                </div>

                {/* Demo hint - smaller and less prominent */}
                <p className="text-xs text-center text-blue-300/30 tracking-wide">
                  Demo: Use PIN 1234
                </p>

                {/* High risk warning */}
                {riskLevel === 'HIGH' && (
                  <motion.div
                    className="flex items-center justify-center gap-2 text-sm text-amber-400 bg-amber-500/10 rounded-lg py-2 px-4"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    transition={{ delay: 0.3 }}
                  >
                    <span className="text-lg">⚠</span>
                    <span className="tracking-wide">High-risk transaction detected</span>
                  </motion.div>
                )}
              </div>
            </motion.div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
