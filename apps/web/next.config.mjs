// Booking URLs can contain a signed email link. Keep their query strings out of dev access logs.
export default {
  logging: { incomingRequests: { ignore: [/^\/manage\//, /^\/(?:api\/)?public\//, /^\/[^/]+\/book(?:[/?]|$)/] } }
};
