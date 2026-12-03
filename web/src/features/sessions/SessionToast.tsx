import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

export type ToastTone = 'success' | 'error' | 'info';

export interface ToastMessage {
  id: number;
  tone: ToastTone;
  text: string;
}

interface ToastContextValue {
  pushToast: (tone: ToastTone, text: string) => void;
  dismissToast: (id: number) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function useSessionToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    return {
      pushToast: () => {},
      dismissToast: () => {},
    };
  }
  return ctx;
}

export function SessionToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const nextIdRef = useRef(1);
  const timersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const dismissToast = useCallback((id: number) => {
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback(
    (tone: ToastTone, text: string) => {
      const id = nextIdRef.current++;
      setToasts((prev) => [...prev.slice(-2), { id, tone, text }]);
      const duration = tone === 'error' ? 5000 : 3000;
      const timer = setTimeout(() => {
        timersRef.current.delete(id);
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, duration);
      timersRef.current.set(id, timer);
    },
    [],
  );

  useEffect(() => {
    const map = timersRef.current;
    return () => {
      for (const timer of map.values()) {
        clearTimeout(timer);
      }
      map.clear();
    };
  }, []);

  const value = useMemo(() => ({ pushToast, dismissToast }), [pushToast, dismissToast]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      {toasts.length > 0 && (
        <div
          aria-live="polite"
          className="pointer-events-none fixed inset-x-0 top-16 z-50 mx-auto flex w-full max-w-md flex-col gap-2 px-4"
        >
          {toasts.map((toast) => {
            const palette =
              toast.tone === 'success'
                ? {
                    bg: 'var(--surface)',
                    border: 'var(--success)',
                    iconColor: 'var(--success)',
                    Icon: CheckCircle2,
                  }
                : toast.tone === 'error'
                  ? {
                      bg: 'var(--surface)',
                      border: 'var(--danger)',
                      iconColor: 'var(--danger)',
                      Icon: AlertCircle,
                    }
                  : {
                      bg: 'var(--surface)',
                      border: 'var(--accent)',
                      iconColor: 'var(--accent)',
                      Icon: Info,
                    };
            const Icon = palette.Icon;

            return (
              <div
                key={toast.id}
                role={toast.tone === 'error' ? 'alert' : 'status'}
                className="pointer-events-auto flex items-start gap-2.5 rounded-2xl border px-3.5 py-2.5 shadow-lg"
                style={{
                  backgroundColor: palette.bg,
                  borderColor: palette.border,
                  color: 'var(--fg)',
                }}
              >
                <Icon
                  className="mt-0.5 h-4 w-4 shrink-0"
                  style={{ color: palette.iconColor }}
                />
                <span className="min-w-0 flex-1 text-xs leading-relaxed font-medium">
                  {toast.text}
                </span>
                <button
                  type="button"
                  onClick={() => dismissToast(toast.id)}
                  aria-label="关闭提示"
                  className="rounded-lg p-0.5"
                  style={{ color: 'var(--muted)' }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </ToastContext.Provider>
  );
}
