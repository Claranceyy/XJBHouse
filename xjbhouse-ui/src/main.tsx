import React from 'react';
import { initLocale } from './i18n';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';

async function start() {
  const container = document.getElementById('app');
  if (!container) return;
  await initLocale().catch(console.error);
  createRoot(container).render(
    <React.StrictMode>
      <ErrorBoundary scope="app">
        <App />
      </ErrorBoundary>
    </React.StrictMode>,
  );
}

void start();
