#ifndef CARGO_XXL_H
#define CARGO_XXL_H
#include <stdint.h>
#if !defined(__STDC_VERSION__) || __STDC_VERSION__ < 202311L
#error "Compile Cargo XXL as ISO C23"
#endif

// The API uses integer hundredths of the named currency and whole grams.
// Negative results indicate invalid input. A zero charge is valid.
[[nodiscard]] int64_t cargo_delivery(int32_t charge_byn_100, int32_t gross_g,
                                     int32_t packing_g, int32_t weighed_g);
// BYN/kg scaled by 10 000. Only for display, not for billing.
[[nodiscard]] int64_t cargo_rate(int32_t charge_byn_100, int32_t gross_g, int32_t packing_g);
// BYN per yuan scaled by 100. The two arguments have different currencies.
[[nodiscard]] int64_t cargo_exchange(int64_t byn_100, int64_t cny_100);
// Apportion one participant's rounded delivery charge to their individual items.
// Positive weights, caller-owned arrays of count elements, no overlapping arrays.
// The total weight must fit in int32_t. Tied remainders follow input order.
[[nodiscard]] bool cargo_allocate(int32_t charge_byn_100, const int32_t *weights_g,
                                   int32_t count, int32_t *costs_byn_100);
#endif
