import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { applyPairingFromUrl } from './api/client';
import './styles/app.css';

// ワンタップ自動接続リンク (?server=...&token=...) があれば即座に反映してURLから消去
applyPairingFromUrl();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // ignore SW registration failure in unsupported contexts
    });
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
