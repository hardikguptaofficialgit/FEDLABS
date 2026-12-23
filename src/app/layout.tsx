import type { Metadata } from "next";
import { Inter, Outfit } from "next/font/google";
import { SessionProviderWrapper } from "@/components/providers/SessionProviderWrapper";
import "./globals.css";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
});

const outfit = Outfit({
  subsets: ["latin"],
  variable: "--font-outfit",
  display: "swap",
});

export const metadata: Metadata = {
  title: "FED Labs | Unify - AI Marketing Agents for Founders",
  description:
    "Unify by FED Labs - unified AI agents for founder marketing. Connect Reddit, X, and team accounts. Built by FED Engineering.",
  keywords: [
    "FED Labs",
    "FED Society",
    "startup intelligence",
    "founder operating system",
  ],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${inter.variable} ${outfit.variable} h-full`}>
      <body className="flex min-h-full flex-col bg-page-bg text-text-primary font-sans antialiased">
        <SessionProviderWrapper>{children}</SessionProviderWrapper>
      </body>
    </html>
  );
}
