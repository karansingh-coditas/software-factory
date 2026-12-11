import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { SunsetProvider, Toaster } from "@coditas-ai/sunset-ui";
import "@coditas-ai/sunset-ui/styles.css";
import "@coditas-ai/sunset-ui/base.css";
import { App } from "./App.tsx";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SunsetProvider theme="system" canvas>
      <App />
      <Toaster />
    </SunsetProvider>
  </StrictMode>,
);
