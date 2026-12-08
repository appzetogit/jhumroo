import React, { useEffect, useState } from 'react';
import { BrowserRouter as Router, Routes, Route, useLocation, Navigate, Link, useParams } from 'react-router-dom';
import { ThemeProvider, useTheme } from './context/ThemeContext';
import { AdminConfigProvider } from './context/AdminConfigContext';
import AdminLayout from './modules/admin/AdminLayout';
import AdminLogin from './modules/admin/pages/AdminLogin';
import adminAuthService from './services/adminAuthService';
import adminStaticPageService from './services/adminStaticPageService';
import api from './services/api';
import LenisProvider from './components/LenisProvider';
import { FaGooglePlay, FaApple } from 'react-icons/fa';
import logo from './assets/loginPage/Logo.png';

const storeBtn = 'flex items-center gap-3 px-5 py-3 rounded-xl bg-white text-black hover:bg-white/90 transition';

const LandingPage = () => {
  const [links, setLinks] = useState({});

  useEffect(() => {
    adminStaticPageService.getAppLinks()
      .then((res) => res.success && setLinks(res.links))
      .catch((err) => console.error('Error fetching app links:', err));
  }, []);

  return (
    <div className="relative flex flex-col items-center justify-center h-full min-h-screen gap-4 px-4 text-center bg-black text-white">
      <img src={logo} alt="Jhumroo" className="w-24 h-24 object-contain" />
      <h1 className="text-3xl font-bold">Jhumroo</h1>
      <p className="text-white/70">Short videos, made for you.</p>
      <div className="flex flex-col sm:flex-row gap-3 mt-4">
        {links.playStoreUrl && (
          <a href={links.playStoreUrl} target="_blank" rel="noopener noreferrer" className={storeBtn}>
            <FaGooglePlay size={24} />
            <span className="text-left leading-tight"><span className="block text-xs">GET IT ON</span><span className="block font-semibold">Google Play</span></span>
          </a>
        )}
        {links.appStoreUrl && (
          <a href={links.appStoreUrl} target="_blank" rel="noopener noreferrer" className={storeBtn}>
            <FaApple size={26} />
            <span className="text-left leading-tight"><span className="block text-xs">Download on the</span><span className="block font-semibold">App Store</span></span>
          </a>
        )}
      </div>
      <div className="absolute bottom-6 inset-x-4 flex flex-wrap justify-center gap-x-6 gap-y-2 text-sm text-white/60">
        <Link to="/terms-and-condition" className="hover:text-white underline">Terms & Conditions</Link>
        <Link to="/privacy-policy" className="hover:text-white underline">Privacy Policy</Link>
        <Link to="/child-policy" className="hover:text-white underline">Child Policy</Link>
        <Link to="/support" className="hover:text-white underline">Support</Link>
      </div>
    </div>
  );
};

const StaticPage = ({ slug }) => {
  const [page, setPage] = useState(null);

  useEffect(() => {
    adminStaticPageService.getStaticPage(slug)
      .then((res) => res.success && setPage(res.page))
      .catch((err) => console.error('Error fetching page:', err));
  }, [slug]);

  return (
    <div className="min-h-screen h-full overflow-y-auto bg-black text-white px-4 py-8">
      <div className="max-w-3xl mx-auto">
        <Link to="/" className="text-sm text-white/60 hover:text-white">&larr; Back</Link>
        <h1 className="text-3xl font-bold mt-4 mb-6">{page?.title}</h1>
        {!page ? <p className="text-white/60">Loading...</p>
          : <div className="whitespace-pre-wrap text-white/80 leading-relaxed">{page.content || 'Content coming soon.'}</div>}
      </div>
    </div>
  );
};

const input = 'w-full rounded-xl bg-white/5 border border-white/10 px-4 py-3 text-white placeholder-white/30 outline-none focus:border-[#FE2C55] transition';

const SupportPage = () => {
  const [form, setForm] = useState({ name: '', email: '', phoneNumber: '', reason: '' });
  const [status, setStatus] = useState({ sending: false, done: false, error: '' });
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });

  const submit = async (e) => {
    e.preventDefault();
    setStatus({ sending: true, done: false, error: '' });
    try {
      await api.post('/support-requests/public', form);
      setStatus({ sending: false, done: true, error: '' });
    } catch (err) {
      setStatus({ sending: false, done: false, error: err?.message || 'Something went wrong. Please try again.' });
    }
  };

  return (
    <div className="min-h-screen h-full overflow-y-auto bg-black text-white px-4 py-8">
      <div className="max-w-xl mx-auto">
        <Link to="/" className="text-sm text-white/60 hover:text-white">&larr; Back</Link>
        <div className="flex flex-col items-center text-center mt-6 mb-8">
          <img src={logo} alt="Jhumroo" className="w-16 h-16 object-contain" />
          <h1 className="text-3xl font-bold mt-4">How can we help?</h1>
          <p className="text-white/60 mt-2">Send us your question or problem. Our team replies to your email within 24–48 hours.</p>
        </div>

        {status.done ? (
          <div className="rounded-2xl border border-white/10 bg-white/5 p-8 text-center">
            <div className="text-4xl mb-3">✓</div>
            <h2 className="text-xl font-semibold">Request received</h2>
            <p className="text-white/60 mt-2">We'll get back to you at <span className="text-white">{form.email}</span> within 24–48 hours.</p>
          </div>
        ) : (
          <form onSubmit={submit} className="rounded-2xl border border-white/10 bg-white/5 p-6 space-y-4">
            <input className={input} placeholder="Your name" value={form.name} onChange={set('name')} required maxLength={60} />
            <input className={input} type="email" placeholder="Email address" value={form.email} onChange={set('email')} required />
            <input className={input} type="tel" placeholder="Mobile number (optional)" value={form.phoneNumber} onChange={set('phoneNumber')} maxLength={10} pattern="[6-9][0-9]{9}" />
            <textarea className={`${input} min-h-[140px] resize-y`} placeholder="Describe your issue" value={form.reason} onChange={set('reason')} required maxLength={1000} />
            {status.error && <p className="text-sm text-[#FE2C55]">{status.error}</p>}
            <button type="submit" disabled={status.sending} className="w-full rounded-xl bg-[#FE2C55] py-3 font-semibold hover:bg-[#FE2C55]/90 disabled:opacity-60 transition">
              {status.sending ? 'Sending…' : 'Submit request'}
            </button>
          </form>
        )}

        <p className="text-center text-sm text-white/50 mt-6">Have the app? Go to Settings → Help Center → Support.</p>
      </div>
    </div>
  );
};

const ANDROID_PACKAGE = 'com.user.jhumroo';

/**
 * /reel/:id — where a shared reel link lands when the app is NOT installed (with the app, Android opens the
 * link in the app via assetlinks.json). Plays the reel in its own orientation, plus open-app / store buttons.
 */
const ReelPage = () => {
  const { id } = useParams();
  const [reel, setReel] = useState(null);
  const [error, setError] = useState('');
  const [links, setLinks] = useState({});

  useEffect(() => {
    api.get(`/reels/${id}`)
      .then((res) => (res.success && res.reel ? setReel(res.reel) : setError(res.message || 'Reel not found')))
      .catch((err) => setError(err?.message || 'Reel not found'));
    adminStaticPageService.getAppLinks()
      .then((res) => res.success && setLinks(res.links))
      .catch(() => {});
  }, [id]);

  const isAndroid = /android/i.test(navigator.userAgent);
  // Android: opens the app on this reel, or the Play Store when it isn't installed.
  const openInApp = `intent://jhumroo.in/reel/${id}#Intent;scheme=https;package=${ANDROID_PACKAGE};end`;
  const unavailable = error || reel?.isActive === false || reel?.user?.isPrivate;
  const user = reel?.user;

  return (
    <div className="min-h-screen h-full overflow-y-auto bg-black text-white px-4 py-6">
      <div className="max-w-md mx-auto flex flex-col items-center gap-4">
        <Link to="/" className="flex items-center gap-2 self-start">
          <img src={logo} alt="Jhumroo" className="w-8 h-8 object-contain" />
          <span className="font-bold">Jhumroo</span>
        </Link>

        {!reel && !error ? (
          <p className="text-white/60 py-24">Loading…</p>
        ) : unavailable ? (
          <div className="text-center py-20">
            <h1 className="text-xl font-semibold">{reel?.user?.isPrivate ? 'This account is private' : 'This reel is not available'}</h1>
            <p className="text-white/60 mt-2">Open Jhumroo to see more reels.</p>
          </div>
        ) : (
          <>
            {/* object-contain: portrait, landscape and square reels all show uncropped, as uploaded */}
            {reel.isPhoto ? (
              <img src={reel.video?.url} alt={reel.caption || 'Jhumroo post'} className="w-full max-h-[75vh] object-contain rounded-2xl bg-white/5" />
            ) : (
              <video
                src={reel.video?.url}
                poster={reel.video?.thumbnail}
                className="w-full max-h-[75vh] object-contain rounded-2xl bg-white/5"
                controls
                autoPlay
                muted
                loop
                playsInline
              />
            )}
            <div className="w-full">
              {user && (
                <p className="font-semibold">@{user.username}{user.isVerified ? ' ✓' : ''}</p>
              )}
              {reel.caption && <p className="text-white/80 mt-1 whitespace-pre-wrap break-words">{reel.caption}</p>}
            </div>
          </>
        )}

        <div className="w-full flex flex-col gap-3 mt-2">
          {isAndroid ? (
            <a href={openInApp} className="w-full text-center rounded-xl bg-[#FE2C55] py-3 font-semibold hover:bg-[#FE2C55]/90 transition">
              Open in Jhumroo app
            </a>
          ) : null}
          <div className="flex flex-col sm:flex-row gap-3 justify-center">
            {links.playStoreUrl && (
              <a href={links.playStoreUrl} target="_blank" rel="noopener noreferrer" className={storeBtn}>
                <FaGooglePlay size={24} />
                <span className="text-left leading-tight"><span className="block text-xs">GET IT ON</span><span className="block font-semibold">Google Play</span></span>
              </a>
            )}
            {links.appStoreUrl && (
              <a href={links.appStoreUrl} target="_blank" rel="noopener noreferrer" className={storeBtn}>
                <FaApple size={26} />
                <span className="text-left leading-tight"><span className="block text-xs">Download on the</span><span className="block font-semibold">App Store</span></span>
              </a>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

const AppContent = () => {
  const { pathname } = useLocation();
  const { theme } = useTheme();

  useEffect(() => {
    const isAdminRoute = pathname.startsWith('/admin');
    document.body.classList.toggle('app-admin-route', isAdminRoute);
    return () => document.body.classList.remove('app-admin-route');
  }, [pathname]);

  return (
    <div className={`theme-app-shell relative w-full max-w-full h-full min-h-full mx-auto flex flex-col overflow-hidden shadow-2xl ${theme === 'light' ? 'theme-is-light' : 'theme-is-dark'}`}>
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/terms-and-condition" element={<StaticPage slug="terms-and-condition" />} />
        <Route path="/privacy-policy" element={<StaticPage slug="privacy-policy" />} />
        <Route path="/child-policy" element={<StaticPage slug="child-policy" />} />
        <Route path="/support" element={<SupportPage />} />
        <Route path="/reel/:id" element={<ReelPage />} />
        <Route path="/admin/login" element={<AdminLogin />} />
        <Route
          path="/admin/*"
          element={adminAuthService.isAdminAuthenticated() ? <AdminLayout /> : <Navigate to="/admin/login" replace />}
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </div>
  );
};

function App() {
  return (
    <Router>
      <LenisProvider>
        <ThemeProvider>
          <AdminConfigProvider>
            <AppContent />
          </AdminConfigProvider>
        </ThemeProvider>
      </LenisProvider>
    </Router>
  );
}

export default App;
