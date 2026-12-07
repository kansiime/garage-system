'use client';
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import AppShell from './Navbar';

export default function ProtectedRoute({ children }) {
  const router = useRouter();
  useEffect(() => {
    const token = localStorage.getItem('access_token');
    if (!token) router.push('/login');
  }, [router]);
  return <AppShell>{children}</AppShell>;
}
