import axios from 'axios';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8000/api';

const api = axios.create({ baseURL: API_URL });

api.interceptors.request.use((config) => {
  if (typeof window !== 'undefined') {
    const token = localStorage.getItem('access_token');
    if (token) config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (res) => res,
  (err) => {
    if (err.response?.status === 401 && typeof window !== 'undefined') {
      localStorage.removeItem('access_token');
      localStorage.removeItem('refresh_token');
      localStorage.removeItem('user');
      if (window.location.pathname !== '/login') window.location.href = '/login';
    }
    return Promise.reject(err);
  }
);

export const auth = {
  login: (u, p) => api.post('/auth/login/', { username: u, password: p }),
  me: () => api.get('/auth/users/me/'),
};

export const downloadFile = async (url, filename) => {
  const res = await api.get(url, { responseType: 'blob' });
  const blobUrl = window.URL.createObjectURL(new Blob([res.data]));
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => window.URL.revokeObjectURL(blobUrl), 1000);
};

// Names shown for form fields when the server rejects one of them.
const FIELD_LABELS = {
  customer_name: 'Customer name', customer_phone: 'Customer phone',
  party_name: 'Name', party_phone: 'Phone', name: 'Name', phone: 'Phone',
  amount: 'Amount', amount_paid: 'Amount paid', use_deposit: 'Deposit',
  reference: 'Reference', notes: 'Notes', note: 'Note', email: 'Email',
  quantity: 'Quantity', unit_price: 'Unit price', items: 'Items',
  paid_on: 'Date', sale_date: 'Sale date', promised_date: 'Promised date',
  credit_limit: 'Credit limit', username: 'Username', password: 'Password',
  sku: 'SKU', category: 'Category', selling_price: 'Selling price', cost_price: 'Cost price',
};
const fieldLabel = (key) => FIELD_LABELS[key]
  || key.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

// Server messages say "this field"; name the field instead.
const tidy = (msg) => msg
  .replace(/^Ensure this field has no more than (\d+) characters\.$/, 'no more than $1 characters.')
  .replace(/^This field may not be blank\.$/, 'is required.')
  .replace(/^This field is required\.$/, 'is required.');

// Turn a DRF error response into one readable line, naming each field.
export const apiError = (err, fallback = 'Something went wrong.') => {
  const d = err?.response?.data;
  if (!d || typeof d !== 'object') return fallback;
  if (d.detail) return String(d.detail);
  const flat = (v) => (Array.isArray(v) ? v.map(flat).filter(Boolean).join(' ')
    : typeof v === 'object' && v ? Object.entries(v).map(([k, x]) => line(k, x)).join(' ') : String(v));
  const line = (key, v) => {
    const text = flat(v);
    if (!text || key === 'non_field_errors' || /^\d+$/.test(key)) return text;
    return `${fieldLabel(key)}: ${tidy(text)}`;
  };
  return Object.entries(d).map(([k, v]) => line(k, v)).filter(Boolean).join(' ') || fallback;
};

export default api;