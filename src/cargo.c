#include "cargo.h"
#include <stdckdint.h>

// For non-negative amounts, round to nearest, ties up, without doubling n.
static int64_t rounded(int64_t n, int64_t d) {
    return n / d + (n % d >= d / 2 + d % 2);
}

static bool valid(int32_t charge, int32_t gross, int32_t packing) {
    return charge >= 0 && packing >= 0 && gross > packing;
}

int64_t cargo_delivery(int32_t charge, int32_t gross, int32_t packing, int32_t weight) {
    if (!valid(charge, gross, packing) || weight < 0 || weight > gross - packing)
        return -1;
    return rounded((int64_t)charge * weight, gross - packing);
}

int64_t cargo_rate(int32_t charge, int32_t gross, int32_t packing) {
    if (!valid(charge, gross, packing)) return -1;
    return rounded((int64_t)charge * 100000, gross - packing);
}

int64_t cargo_exchange(int64_t byn_100, int64_t cny_100) {
    if (byn_100 < 0 || cny_100 <= 0 || byn_100 > INT64_MAX / 100) return -1;
    return rounded(byn_100 * 100, cny_100);
}

bool cargo_allocate(int32_t charge, const int32_t *w, int32_t n, int32_t *out) {
    if (!w || !out || charge < 0 || n <= 0) return false;
    int32_t sum = 0;
    for (int32_t i = 0; i < n; ++i)
        if (w[i] <= 0 || ckd_add(&sum, sum, w[i])) return false;

    int32_t remaining = charge;
    for (int32_t i = 0; i < n; ++i) {
        out[i] = (int32_t)((int64_t)charge * w[i] / sum);
        remaining -= out[i];
    }
    // A row that already received an extra unit has a negative residual.
    // The usual case is a small number of purchases per participant.
    while (remaining > 0) {
        int32_t best = 0;
        int64_t max_residual = -1;
        for (int32_t i = 0; i < n; ++i) {
            const int64_t residual = (int64_t)charge*w[i] - (int64_t)out[i]*sum;
            if (residual > max_residual) {
                best = i;
                max_residual = residual;
            }
        }
        ++out[best];
        --remaining;
    }
    return true;
}
