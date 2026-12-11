import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import {
  ActionIcon,
  Badge,
  Button,
  Modal,
  MantineProvider,
  MultiSelect,
  NumberInput,
  SegmentedControl,
  Select,
  TextInput,
  createTheme,
} from "@mantine/core";
import "@mantine/core/styles.css";
import "@mantine/data-grid/styles.css";
import "@xyflow/react/dist/style.css";
import "./index.css";
import { App } from "./App";

/**
 * Compact desktop theme: shrunk font/spacing tokens (everything sized by
 * token — gaps, padding, text — compacts globally) plus small default
 * component sizes. This app targets desktop screens only.
 */
const theme = createTheme({
  fontSizes: {
    xs: "10px",
    sm: "12px",
    md: "13px",
    lg: "15px",
    xl: "18px",
  },
  spacing: {
    xs: "6px",
    sm: "8px",
    md: "12px",
    lg: "16px",
    xl: "20px",
  },
  headings: {
    sizes: {
      h1: { fontSize: "26px", lineHeight: "1.2" },
      h2: { fontSize: "20px", lineHeight: "1.25" },
      h3: { fontSize: "16px", lineHeight: "1.3" },
      h4: { fontSize: "14px", lineHeight: "1.35" },
      h5: { fontSize: "13px", lineHeight: "1.4" },
      h6: { fontSize: "12px", lineHeight: "1.4" },
    },
  },
  components: {
    Button: Button.extend({ defaultProps: { size: "sm", radius: "sm" } }),
    TextInput: TextInput.extend({ defaultProps: { size: "sm" } }),
    Select: Select.extend({ defaultProps: { size: "sm" } }),
    NumberInput: NumberInput.extend({ defaultProps: { size: "sm" } }),
    MultiSelect: MultiSelect.extend({ defaultProps: { size: "sm" } }),
    SegmentedControl: SegmentedControl.extend({ defaultProps: { size: "xs" } }),
    Badge: Badge.extend({ defaultProps: { size: "xs" } }),
    ActionIcon: ActionIcon.extend({ defaultProps: { size: "sm" } }),
    Modal: Modal.extend({ defaultProps: { size: "sm" } }),
  },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <MantineProvider theme={theme} defaultColorScheme="auto">
      <App />
    </MantineProvider>
  </StrictMode>,
);
