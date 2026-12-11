import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'DocChat: answers from your documents',
  description: 'Upload your documents and ask questions. Every answer cites the exact passage it came from.',
};

// Runs before first paint so a dark-mode user never sees a white flash:
// the saved choice, else the system setting.
const THEME_SCRIPT = `try{var t=localStorage.getItem('docchat-theme');if(t!=='light'&&t!=='dark')t=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';document.documentElement.classList.toggle('dark',t==='dark')}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="font-sans antialiased">{children}</body>
    </html>
  );
}
