const stub = new URL("./erc8004-deployment-publication-stub.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "./service-deployment-publication.mjs") {
    return { format: "module", shortCircuit: true, url: stub };
  }
  return nextResolve(specifier, context);
}
