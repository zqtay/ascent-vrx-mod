// Image imports resolve to a URL (inlined as a data: URL in the single-file build).
declare module "*.png" {
  const src: string;
  export default src;
}
