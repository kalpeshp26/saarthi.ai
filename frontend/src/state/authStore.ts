import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type UsageContext = 'personal' | 'testing' | 'demo';

interface User {
  id: string; // user_id from backend
  name: string;
  email: string;
  phone?: string;
  accountAge: Date;
  usageContext: UsageContext;
  pin?: string;
}

interface AuthState {
  isAuthenticated: boolean;
  user: User | null;
  
  // Auth actions
  login: (email: string, password: string) => Promise<boolean>;
  signup: (data: { name: string; email: string; password: string; phone?: string }) => Promise<boolean>;
  logout: () => void;
  
  // User setup
  setUsageContext: (context: UsageContext) => void;
  setPin: (pin: string) => void;
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      isAuthenticated: false,
      user: null,

      login: async (email: string, password: string) => {
        try {
          // Call backend login API
          const response = await fetch('http://localhost:3000/auth/login', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ email }),
          });

          if (!response.ok) {
            throw new Error('Login failed');
          }

          const data = await response.json();
          
          if (data.success && data.user) {
            set({
              isAuthenticated: true,
              user: {
                id: data.user.user_id,
                name: data.user.name || 'User',
                email: data.user.email,
                phone: data.user.phone,
                accountAge: new Date(data.user.account_created_at),
                usageContext: data.user.usage_context || 'personal',
              },
            });
            return true;
          }
          
          return false;
        } catch (error) {
          console.error('Login error:', error);
          return false;
        }
      },

      signup: async (data) => {
        try {
          // Generate user_id from email
          const user_id = data.email.split('@')[0] + '_' + Date.now();
          
          // Validate PIN (should be 4 digits)
          const pin = data.password; // Using password field as PIN
          if (!/^\d{4}$/.test(pin)) {
            console.error('PIN must be 4 digits');
            return false;
          }
          
          // Call backend register API
          const response = await fetch('http://localhost:3000/auth/register', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              user_id,
              name: data.name,
              email: data.email,
              phone: data.phone,
              pin: pin,
              usageContext: 'personal',
            }),
          });

          if (!response.ok) {
            const errorData = await response.json();
            console.error('Signup error:', errorData);
            return false;
          }

          const result = await response.json();
          
          if (result.success) {
            // Auto-login after signup
            set({
              isAuthenticated: true,
              user: {
                id: user_id,
                name: data.name,
                email: data.email,
                phone: data.phone,
                accountAge: new Date(),
                usageContext: 'personal',
              },
            });
            return true;
          }
          
          return false;
        } catch (error) {
          console.error('Signup error:', error);
          return false;
        }
      },

      logout: () => {
        set({
          isAuthenticated: false,
          user: null,
        });
      },

      setUsageContext: (context) => {
        const user = get().user;
        if (user) {
          set({ user: { ...user, usageContext: context } });
        }
      },

      setPin: (pin) => {
        const user = get().user;
        if (user) {
          set({ user: { ...user, pin } });
        }
      },
    }),
    {
      name: 'saarthi-auth',
      partialize: (state) => ({
        isAuthenticated: state.isAuthenticated,
        user: state.user,
      }),
    }
  )
);
