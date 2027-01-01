export class CallbackRejected extends Error {}
// The provider answered and said no. Any other error means the outcome is unknown.
export class ProviderRefused extends Error {}
