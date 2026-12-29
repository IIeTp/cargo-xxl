#include "cargo.h"
#include <stddef.h>
// One synchronous browser call at a time. Native code uses caller-owned buffers.
static constexpr int32_t capacity = 16384;
static int32_t weights[capacity], shares[capacity];
int32_t *cargo_weights(void) { return weights; }
int32_t *cargo_shares(void) { return shares; }
int32_t cargo_capacity(void) { return capacity; }
bool cargo_distribute(int32_t charge, int32_t n) {
    return n > 0 && n <= capacity && cargo_allocate(charge, weights, n, shares);
}
