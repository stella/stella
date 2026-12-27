// Fonts Metro bundles as assets; importing one gives its asset id.
declare module "*.ttf" {
  const asset: number;
  export default asset;
}

// Raster images Metro bundles as assets; importing one gives its asset id.
declare module "*.png" {
  const asset: number;
  export default asset;
}

// Vector drawables Metro bundles for Android; importing one gives its asset id.
declare module "*.xml" {
  const asset: number;
  export default asset;
}

// Fonts the document viewer's web bundle declares itself: there, importing
// one gives the URL Metro serves it at.
declare module "*.woff2" {
  const asset: string | { uri: string } | number;
  export default asset;
}

declare module "*.wasm" {
  const asset: string | { uri: string } | number;
  export default asset;
}
