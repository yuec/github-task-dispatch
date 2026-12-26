import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import { TooltipProvider } from './components/ui/tooltip';
import { ToastProvider } from './components/ui/toaster';
import { App } from './App';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <AppErrorBoundary>
        <TooltipProvider delayDuration={300}>
          <ToastProvider>
            <App />
          </ToastProvider>
        </TooltipProvider>
      </AppErrorBoundary>
    </React.StrictMode>
  );
}
