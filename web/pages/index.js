import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { api } from '../api';

export default function Login() {
  const router = useRouter();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => { setReady(true); }, []);

  async function login(event) {
    event.preventDefault();
    setError('');
    setPending(true);
    try {
      const fields = new FormData(event.currentTarget);
      const { accessToken, role } = await api('/auth/login', Object.fromEntries(fields));
      sessionStorage.setItem('token', accessToken);
      sessionStorage.setItem('role', role);
      await router.push(role === 'TECHNICIAN' ? '/jobs' : role === 'DISPATCHER' ? '/assign' : '/board');
    } catch (error) {
      setError(error.message);
    } finally {
      setPending(false);
    }
  }

  return <main className="shell login-page">
    <section className="panel login-panel" aria-labelledby="login-title">
      <h1 id="login-title">Sign in</h1>
      {error && <p className="message error" role="alert">{error}</p>}
      <form className="stack" method="post" onSubmit={login}>
        <label>Username or technician ID <input name="username" autoComplete="username" required /></label>
        <label>Password <input name="password" type="password" autoComplete="current-password" required /></label>
        <button disabled={!ready || pending}>{pending ? 'Signing in…' : 'Log in'}</button>
      </form>
    </section>
  </main>;
}
