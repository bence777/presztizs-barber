window.dataLayer = window.dataLayer || [];
window.gtag = window.gtag || function gtag() { window.dataLayer.push(arguments); };
window.gtag('js', new Date());
// Standard GTM startup event enables the container's page-load triggers.
window.dataLayer.push({ 'gtm.start': Date.now(), event: 'gtm.js' });
var demetersGtm = document.createElement('script');
demetersGtm.async = true;
demetersGtm.src = 'https://www.googletagmanager.com/gtm.js?id=GTM-N3S9CK9D';
document.head.appendChild(demetersGtm);
