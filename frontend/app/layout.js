import './globals.css';
import { ToastProvider } from '@/components/Toast';

export const metadata = { title: 'Garage Management System' };

export default function RootLayout({ children }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Apply the saved theme before the page paints, so there's no flash */}
        <script dangerouslySetInnerHTML={{ __html:
          "try{if(localStorage.getItem('theme')==='dark')document.documentElement.classList.add('dark')}catch(e){}" }} />
      </head>
      <body>
        <ToastProvider>
          {children}
        </ToastProvider>
      </body>
    </html>
  );
}