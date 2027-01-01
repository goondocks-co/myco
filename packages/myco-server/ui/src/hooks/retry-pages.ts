/** A read of several pages, as far as trying it again needs it. */
interface PagedQuery {
  isFetchNextPageError: boolean;
  fetchNextPage: (options: { cancelRefetch: boolean }) => Promise<unknown>;
  refetch: () => Promise<unknown>;
}

/** Tries a paged read again where it failed: the page that did not arrive, or else the read as a whole. */
export const retryPages = (query: PagedQuery): void => {
  void (query.isFetchNextPageError ? query.fetchNextPage({ cancelRefetch: false }) : query.refetch());
};
