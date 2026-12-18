declare module "*adguard_url_tracking.txt?rules" {
  const filter: { readonly header: string; text(): string };
  export default filter;
}
