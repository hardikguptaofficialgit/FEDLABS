import { redirect } from "next/navigation";

/** Connections is the only live page, so /dashboard lands there. */
export default function DashboardPage() {
  redirect("/dashboard/connections");
}
