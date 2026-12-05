(() => {
  const root=document.documentElement;
  const product=/\/product(?:\/|$)/.test(location.pathname);
  const admin=/^\/admin(?:\/|$)/.test(location.pathname);
  const read=key=>{try{return localStorage.getItem(key);}catch{return null;}};
  const palette=read('o2-appearance-palette') ?? read(admin?'o2-admin-palette':'o2-employee-palette') ?? read('o2-workbench-palette');
  const mode=read('o2-appearance-mode') ?? (product?'dark':read(admin?'o2-admin-focus':'o2-employee-focus'));
  root.dataset.theme=['cobalt','midnight','sapphire','sky','cloud','ember'].includes(palette)?palette:'cobalt';
  root.dataset.employeeTheme=mode==='dark'?'dark':'light';
})();
