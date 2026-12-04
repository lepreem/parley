import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client";
import { BrowserRouter } from "react-router-dom";
import "@fontsource-variable/ibm-plex-sans";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./index.css";
import App from "./App.tsx";
import { persistOptions, queryClient } from "./lib/queryClient";
import { AuthProvider } from "./hooks/auth/AuthProvider";
import { ThemeProvider } from "./hooks/theme/ThemeProvider";
import { ToastProvider } from "./hooks/toast/ToastProvider";
import { Toaster } from "./components/feedback/Toaster";

/**
 * A tab opened before a deploy asks for page code by its old name, which the
 * new build no longer has. Loading the page again gets the new build. Once
 * a minute at most, so a chunk that's missing for another reason can't
 * reload the page forever.
 */
const RELOADED_AT_KEY = "parley-reloaded-for-deploy";
window.addEventListener("vite:preloadError", (event) => {
  try {
    const last = Number(sessionStorage.getItem(RELOADED_AT_KEY));
    if (Date.now() - last < 60_000) return;
    sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now()));
  } catch {
    return;
  }
  event.preventDefault();
  window.location.reload();
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PersistQueryClientProvider
      client={queryClient}
      persistOptions={persistOptions}
    >
      <ThemeProvider>
        <AuthProvider>
          <ToastProvider>
            <BrowserRouter>
              <App />
            </BrowserRouter>
            <Toaster />
          </ToastProvider>
        </AuthProvider>
      </ThemeProvider>
    </PersistQueryClientProvider>
  </StrictMode>,
);
