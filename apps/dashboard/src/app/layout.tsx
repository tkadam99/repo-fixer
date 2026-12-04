import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./style.css";

export const metadata: Metadata = {
  title: "repo-fixer experiments",
  description: "Recorded results, live trajectories, and the dev run queue.",
};

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="site-header">
          <div className="container site-nav">
            <a className="brand" href="/">repo-fixer</a>
            <nav aria-label="Dashboard">
              <a href="/">Runs</a>
              <a href="/experiments">Experiments</a>
              <a href="/start">Start run</a>
            </nav>
          </div>
        </header>
        <main className="container">{children}</main>
      </body>
    </html>
  );
}
