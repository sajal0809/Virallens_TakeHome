import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'DocChat: answers from your documents',
  description: 'Upload your documents and ask questions. Every answer cites the exact passage it came from.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="font-sans antialiased">{children}</body>
    </html>
  );
}
