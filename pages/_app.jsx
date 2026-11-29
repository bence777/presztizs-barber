import '../styles/globals.css';
import Script from 'next/script';
import { LanguageProvider } from '../components/LanguageProvider';
export default function App({ Component, pageProps }) {
  return <LanguageProvider initialLanguage={pageProps.language} availableLanguages={pageProps.availableLanguages}>
    <Script id="demeters-google-tag-manager" src="/scripts/google-tag-manager.js" strategy="afterInteractive" />
    <Component {...pageProps} />
  </LanguageProvider>;
}
