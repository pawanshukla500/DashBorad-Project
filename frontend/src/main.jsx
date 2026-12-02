import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import './index.css';
import { installChunkErrorRecovery } from './utils/chunkReload';

// Reload once when a lazily loaded page chunk from an older release is gone.
installChunkErrorRecovery();

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    {/* react-router 7 wraps navigation in startTransition by default. Every page is
        a lazy chunk under one Suspense boundary, so that kept the old page and its
        sidebar/tab state on screen until the new chunk loaded, wiped dates typed
        into URL-backed inputs, and doubled history entries on repeat clicks.
        `useTransitions={false}` restores v6's synchronous updates. */}
    <BrowserRouter useTransitions={false}>
      <App />
    </BrowserRouter>
  </React.StrictMode>
);
