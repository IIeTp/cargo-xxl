#include "cargo.h"
#include <stdio.h>
#include <limits.h>
#include <stdlib.h>
#define CHECK(e) do { if (!(e)) {fprintf(stderr,"Failed at line %d: %s\n", __LINE__, #e);return 1;} } while (0)
typedef struct { int32_t residue, index; } Rank;
static int by_remainder(const void *a,const void *b) {
    const Rank *x=a,*y=b;
    return x->residue==y->residue ? x->index-y->index : y->residue-x->residue;
}

static int check_rounding(void) {
    enum { count=4096 };
    int32_t weights[count],expected[count],parts[count];
    Rank rank[count];
    const int32_t charges[]={0,1,5,2048,4095,65001,INT32_MAX};
    for (int kind=0;kind<3;kind++) {
        int32_t sum=0;
        for (int32_t i=0;i<count;i++) {
            weights[i]=kind==0 ? 100 : 1+313*i%3329;
            if (kind==2 && i==count-1) weights[i]=INT32_MAX-sum;
            sum+=weights[i];
        }
        for (size_t j=0;j<sizeof charges/sizeof *charges;j++) {
            int32_t charge=charges[j],left=charge;
            CHECK(cargo_allocate(charge,weights,count,parts));
            for (int32_t i=0;i<count;i++) {
                int64_t product=(int64_t)charge*weights[i];
                rank[i]=(Rank){(int32_t)(product%sum),i};
                expected[i]=(int32_t)(product/sum);
                left-=expected[i];
            }
            qsort(rank,count,sizeof *rank,by_remainder);
            for (int32_t i=0;i<left;i++) expected[rank[i].index]++;
            for (int32_t i=0;i<count;i++) CHECK(parts[i]==expected[i]);
        }
    }
    return 0;
}

int main(void) {
    CHECK(check_rounding()==0);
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
    puts("C23: 52104 small allocations, large rounding cases and boundary checks passed.");
    return 0;
}
