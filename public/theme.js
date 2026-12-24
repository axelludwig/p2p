// Chargé dans <head> pour appliquer le thème avant le premier affichage.
document.documentElement.dataset.theme = localStorage.getItem('theme') === 'amber' ? 'amber' : 'swiss';
