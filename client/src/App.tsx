import { lazy, Suspense, type ReactNode } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { useAuth } from "./hooks/auth/useAuth";
import { useSignInFailedNotice } from "./hooks/auth/useSignInFailedNotice";
import { RequireAuth } from "./components/auth/RequireAuth";
import { LandingPage } from "./components/auth/LandingPage";
import { LoadingScreen } from "./components/ui/LoadingScreen";
import { Section } from "./components/app/Section";
import {
  canReachLocalServer,
  cloudServer,
  localServer,
  servedByLocalServer,
} from "./config";
import { ChatView } from "./components/chat/ChatView";

// Pages hardly anyone opens Parley on are fetched when first visited, so the
// chat, where nearly every visit starts, doesn't wait for their code.
const ProjectView = lazy(() =>
  import("./components/projects/ProjectView").then((module) => ({
    default: module.ProjectView,
  })),
);
const SettingsPage = lazy(() =>
  import("./components/settings/SettingsPage").then((module) => ({
    default: module.SettingsPage,
  })),
);
const DownloadPage = lazy(() =>
  import("./components/auth/DownloadPage").then((module) => ({
    default: module.DownloadPage,
  })),
);

/** The section's sidebar stays put while a page's code arrives. */
function Page({ children }: { children: ReactNode }) {
  return <Suspense fallback={null}>{children}</Suspense>;
}

/**
 * Landing route: send authenticated users straight to the app. A page the
 * local server served can't reach the cloud, so it opens this computer's
 * section instead.
 */
function LandingRoute() {
  const { user, loading } = useAuth();
  if (servedByLocalServer) return <Navigate to="/local" replace />;
  if (loading) return <LoadingScreen />;
  if (user) return <Navigate to="/chat" replace />;
  return <LandingPage />;
}

function App() {
  useSignInFailedNotice();

  return (
    <Routes>
      <Route path="/" element={<LandingRoute />} />
      <Route element={<RequireAuth />}>
        <Route element={<Section server={cloudServer} />}>
          <Route path="/chat/:conversationId?" element={<ChatView />} />
          <Route
            path="/chat/projects/:projectId"
            element={
              <Page>
                <ProjectView />
              </Page>
            }
          />
          <Route
            path="/chat/settings"
            element={
              <Page>
                <SettingsPage />
              </Page>
            }
          />
        </Route>
      </Route>
      <Route
        path="/download"
        element={
          <Suspense fallback={<LoadingScreen />}>
            <DownloadPage />
          </Suspense>
        }
      />
      {canReachLocalServer ? (
        <Route element={<Section server={localServer} />}>
          <Route path="/local/:conversationId?" element={<ChatView />} />
          <Route
            path="/local/settings"
            element={
              <Page>
                <SettingsPage />
              </Page>
            }
          />
        </Route>
      ) : (
        <Route
          path="/local/:conversationId?"
          element={<Navigate to="/download" replace />}
        />
      )}
      {/* Where the upload, history and job pages used to live. */}
      <Route path="/app" element={<Navigate to="/chat" replace />} />
      <Route path="/history" element={<Navigate to="/chat" replace />} />
      <Route
        path="/jobs/:audioUploadId"
        element={<Navigate to="/chat" replace />}
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

export default App;
