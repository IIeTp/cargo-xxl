#ifndef CARGO_STATEMENT_H
#define CARGO_STATEMENT_H
#include <jansson.h>
#include <stddef.h>
// Read-only preview. All money is in integer hundredths, with the bank's sign.
int cny_preview(const void *pdf,size_t n,json_t **result);
int cny_parse(char *text,json_t **result);
#endif
