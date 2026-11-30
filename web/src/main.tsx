import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { applyPairingFromUrl } from './api/client';
import './styles/app.css';

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

// ワンタップ自動接続リンク (?pair=<code> または ?server=&token=) を反映してから描画
applyPairingFromUrl().finally(() => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
});
