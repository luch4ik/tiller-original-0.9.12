import { Component, type ErrorInfo, type ReactNode } from 'react';

type Props = { children: ReactNode; label: string };
type State = { failed: boolean };

/**
 * Codex's item schema evolves, and one unexpected shape used to blank the
 * whole transcript. Each item renders inside its own boundary so a bad item
 * degrades to a single labelled line instead of taking the app down.
 */
export class ItemBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`Failed to render ${this.props.label}`, error, info);
  }

  render(): ReactNode {
    if (this.state.failed) {
      return (
        <div className="sysrow" data-tone="bad">
          <span className="sysrow__glyph">×</span>
          {this.props.label} — unrenderable
        </div>
      );
    }
    return this.props.children;
  }
}
