import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles/tokens.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Keep a one-line boot marker in ArkWeb console/hilog so device logs can prove
// that the React root mounted and the native javaScriptProxy is present.
console.info(
  `[AO] React root mounted; harmony bridge=${typeof window.__AO_HARMONY_BRIDGE__}`,
);
