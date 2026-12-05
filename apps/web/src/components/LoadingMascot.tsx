const animated = new URL('../assets/carlton-loading.gif', import.meta.url).href;
const still = new URL('../assets/carlton-loading.png', import.meta.url).href;

export function LoadingMascot() {
  return <picture className="loading-mascot" aria-hidden="true">
    <source media="(prefers-reduced-motion: reduce)" srcSet={still}/>
    <img src={animated} alt="" width={170} height={244}/>
  </picture>;
}
