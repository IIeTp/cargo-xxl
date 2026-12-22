#include "cargo.h"
#include <stdio.h>
#include <limits.h>
#define CHECK(e) do { if (!(e)) {fprintf(stderr,"Failed at line %d: %s\n", __LINE__, #e);return 1;} } while (0)
int main(void) {
    CHECK(cargo_delivery(65001,50800,4000,350)==486);
    CHECK(cargo_delivery(65001,50800,4000,46800)==65001);
    CHECK(cargo_rate(65001,50800,4000)==138891);
    CHECK(cargo_exchange(225,500)==45);
    CHECK(cargo_exchange(0,0)==-1);
    CHECK(cargo_exchange(INT64_MAX,1)==-1);
    CHECK(cargo_delivery(0,10,1,1)==0);
    CHECK(cargo_delivery(1,2,0,1)==1);
    CHECK(cargo_delivery(10,10,10,1)==-1);
    CHECK(cargo_delivery(10,10,-1,1)==-1);
    CHECK(cargo_delivery(10,10,1,10)==-1);
    CHECK(cargo_delivery(INT32_MAX,INT32_MAX,0,INT32_MAX)==INT32_MAX);
    int32_t w[104]={1,1,1}, p[104]={0};
    CHECK(cargo_allocate(2,w,3,p) && p[0]==1 && p[1]==1 && p[2]==0);
    CHECK(!cargo_allocate(1,w,4,p));
    CHECK(!cargo_allocate(1,nullptr,1,p));
    w[0]=INT32_MAX;
    CHECK(!cargo_allocate(1,w,2,p));
    for (int32_t n=1;n<=104;n++) {
        w[n-1]=n*7;
        for(int32_t amount=0;amount<=500;amount++){
            CHECK(cargo_allocate(amount,w,n,p));
            int32_t total=0;
            for(int32_t k=0;k<n;k++){ CHECK(p[k]>=0);total+=p[k]; }
            CHECK(total==amount);
        }
    }
    puts("C23: 52104 allocation cases and boundary checks passed.");
    return 0;
}
