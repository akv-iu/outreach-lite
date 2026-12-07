// Runs in <head> before anything paints: the saved light/dark choice, else the computer's setting.
document.documentElement.dataset.theme = localStorage.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
