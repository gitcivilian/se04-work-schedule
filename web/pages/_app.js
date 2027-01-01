import Head from 'next/head';
import '../styles.css';

export default function App({ Component, pageProps }) {
  return <>
    <Head><title>Work Schedule</title></Head>
    <header className="site-header">
      <div className="shell">Work Schedule</div>
    </header>
    <Component {...pageProps} />
  </>;
}
