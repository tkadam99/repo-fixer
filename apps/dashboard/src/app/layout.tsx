import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./style.css";

export const metadata: Metadata = {
  title: "repo-fixer experiments",
  description: "Read-only results and trajectories for repo-fixer runs.",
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
            </nav>
          </div>
        </header>
        <main className="container">{children}</main>
      </body>
    </html>
  );
}
