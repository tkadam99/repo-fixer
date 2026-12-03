import { readOnly } from "../data/db";
import { WritePrivilegeNotice } from "./components";

export const dynamic = "force-dynamic";

export default async function NotFound() {
  const connection = await readOnly(() => Promise.resolve(null)).catch(() => null);
  return <>
    <WritePrivilegeNotice canWrite={connection?.canWrite ?? false} />
    <section className="empty"><h1>Run not found</h1><p><a href="/">Return to runs</a></p></section>
  </>;
}
