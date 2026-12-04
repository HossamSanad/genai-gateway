service SummarizeService {

  type Summary {
    summary     : String;
    provider    : String;
    model       : String;
    totalTokens : Integer;
    requestId   : String;
  }

  /** Summarizes `text` with the gateway's `summarize` prompt template. */
  action summarize(text : String not null) returns Summary;
}
