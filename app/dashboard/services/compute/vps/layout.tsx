import type { ReactNode } from "react";
import "./vm-controls.css";

export default function VmLayout({ children }: { children: ReactNode }) {
  return <div className="vm-workspace contents">{children}</div>;
}
