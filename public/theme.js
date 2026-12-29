// Chargé dans <head> pour appliquer le thème avant le premier affichage.
// Sans choix enregistré, on suit le réglage clair/sombre du système.
(() => {
  const saved = localStorage.getItem('theme');
  const night = saved === 'night' || (saved !== 'day' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = night ? 'night' : 'day';
})();
