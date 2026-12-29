#define _GNU_SOURCE
#include "statement.h"
#include "timing.h"
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#ifndef _WIN32
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

static bool digit(char ch){return ch>='0'&&ch<='9';}
static bool bank_date(const char *s,char iso[11]){
    if(strlen(s)!=8&&strlen(s)!=10)return false;
    if(s[2]!='/'&&(s[2]!='.'||strlen(s)!=10))return false;
    for(size_t i=0;s[i];i++){
        if((i==2||i==5)?s[i]!=s[2]:!digit(s[i]))return false;
    }
    int d=(s[0]-'0')*10+s[1]-'0',m=(s[3]-'0')*10+s[4]-'0';
    int y=atoi(s+6)+(strlen(s)==8?2000:0);
    if(y<2000||y>2099||m<1||m>12)return false;
    const int days[]={0,31,28,31,30,31,30,31,31,30,31,30,31};
    if(d<1||d>days[m]+(m==2&&y%4==0))return false;
    const char *years=s+strlen(s)-2;
    memcpy(iso,(char[]){'2','0',years[0],years[1],'-',s[3],s[4],'-',s[0],s[1],0},11);
    return true;
}

static bool bank_time(const char *s){
    if(strlen(s)!=8)return false;
    for(size_t i=0;i<8;i++){
        if((i==2||i==5)?s[i]!=':':!digit(s[i]))return false;
    }
    return (s[0]<'2'||(s[0]=='2'&&s[1]<'4'))&&s[3]<'6'&&s[6]<'6';
}

// Both reports use a dot before cents. The older report groups thousands with commas.
static bool bank_money(const char *s,int64_t *value){
    bool negative=*s=='-';
    if(negative||*s=='+')++s;
    int64_t n=0;
    int group=0,digits=0;
    bool separated=false;
    for(;*s&&*s!='.';++s){
        if(*s==','){
            if(!group||group>3||(separated&&group!=3))return false;
            separated=true;group=0;continue;
        }
        if(!digit(*s)||++digits>9)return false;
        ++group;n=n*10+(*s-'0');
    }
    if(!group||(separated&&group!=3)||*s!='.'||!digit(s[1])||!digit(s[2])||s[3])return false;
    n=n*100+(s[1]-'0')*10+s[2]-'0';
    *value=negative?-n:n;
    return true;
}
static char *trim(char *p){
    p+=strspn(p," \r\t\f");
    size_t n=strlen(p);
    while(n&&strchr(" \r\t\f",p[n-1]))p[--n]=0;
    return p;
}
// An empty value means the currency is on the next line. Do not infer the
// account currency from contract headings, individual payments or totals.
static const char *account_currency(const char *line){
    static const char *const labels[]={
        "Валюта счета","Валюта счёта","Account currency","Âàëþòà ñ÷åòà"
    };
    for(size_t i=0;i<sizeof labels/sizeof *labels;i++){
        size_t n=strlen(labels[i]);
        if(strncmp(line,labels[i],n))continue;
        const char *p=line+n;
        p+=strspn(p," \t");
        if(!*p)return p;
        if(*p==':')return p+1+strspn(p+1," \t");
    }
    return NULL;
}
// Keep only a recognized shop. A city, country or payment processor alone
// cannot identify a merchant. Never import unrelated dollar transactions.
static const char *merchant(const char *s){
    if(!strcasecmp(s,"WEIXIN*Panduo")||!strcasecmp(s,"WEIXIN*Pinduoduo"))return "pdd";
    if(!strcasecmp(s,"WEIXIN*Taobao")||!strcasecmp(s,"ALP*Taobao")||!strcasecmp(s,"Taobao.com"))return "taobao";
    if(!strcasecmp(s,"1688.com")||!strcasecmp(s,"ALP*1688")||!strcasecmp(s,"WEIXIN*1688"))return "1688";
    if(!strcasecmp(s,"ALP*Dewu")||!strcasecmp(s,"WEIXIN*Dewu"))return "dewu";
    return NULL;
}
static const char *next_merchant(const char *p){
    if(!p)return NULL;
    p+=strspn(p," \t\r\n\f");
    size_t n=strcspn(p," \t\r\n\f");
    char name[48];
    if(!n||n>=sizeof name)return NULL;
    memcpy(name,p,n);name[n]=0;
    return merchant(name);
}

// The timed export uses single spaces within larger amounts. Only join
// groups of three digits that end at the decimal point, never table padding.
static void join_thousands(char *line){
    for(char *p=line;*p;p++){
        if(*p!='.'||p-line<5||!digit(p[1])||!digit(p[2])||
           (p[3]&&p[3]!=' '&&p[3]!='\t'))continue;
        char *end=p;
        while(end-line>=5&&digit(end[-1])&&digit(end[-2])&&digit(end[-3])&&
              end[-4]==' '&&digit(end[-5])){
            char *start=end-5;
            while(start>line&&digit(start[-1]))--start;
            if(start>line&&(start[-1]=='.'||start[-1]==':'))break;
            end[-4]=',';
            end-=4;
        }
    }
}
int cny_parse(char *text,json_t **result){
    *result=NULL;
    json_t *rows=json_array();
    if(!rows)return 500;
    bool byn=false,want_account=false;
    int skipped=0,rc=422;
    char *next=NULL;
    for(char *p=strtok_r(text,"\n",&next);p;p=strtok_r(NULL,"\n",&next)){
        char *line=trim(p);
        if(!*line)continue;
        if(want_account){
            if(strcmp(line,"BYN"))goto reject;
            want_account=false;byn=true;continue;
        }
        const char *currency=account_currency(line);
        if(currency){
            if(!*currency)want_account=true;
            else if(strncmp(currency,"BYN",3)||(currency[3]&&!strchr(" \t",currency[3])))goto reject;
            else byn=true;
            continue;
        }
        if(!digit(*line)||(!strstr(line,"CNY")&&!strstr(line,"USD")))continue;
        bool timed=line[2]=='.';
        if(timed)join_thousands(line);
        char *words[64],*tail=NULL;
        size_t count=0;
        for(char *v=strtok_r(line," \t",&tail);v&&count<64;v=strtok_r(NULL," \t",&tail))
            words[count++]=v;
        char date[11],posted[11];
        int64_t amount,byn_amount,fee;
        size_t operation=timed?2:1;
        const char *shop=NULL;
        bool usd=false,cny=false;
        for(size_t i=operation;i<count;i++){
            if(!strcmp(words[i],"USD"))usd=true;
            if(!strcmp(words[i],"CNY"))cny=true;
            if(!shop&&i>operation)shop=merchant(words[i]);
        }
        if(!timed&&!shop)shop=next_merchant(next);
        if(!cny&&(!usd||!shop||strcmp(shop,"1688")))continue;
        if(count<operation+6||count==64||cny==usd||strcmp(words[count-4],usd?"USD":"CNY")||
           (timed&&!bank_time(words[1]))||
           !bank_date(words[0],date)||!bank_date(words[count-3],posted)||
           words[0][2]!=words[count-3][2]||
           !bank_money(words[count-5],&amount)||!bank_money(words[count-2],&fee)||
           !bank_money(words[count-1],&byn_amount)||!amount||!byn_amount||
           (amount<0)!=(byn_amount<0)){
            ++skipped;continue;
        }
        if(json_array_size(rows)>=10000){rc=413;goto reject;}
        bool pdd=shop&&!strcmp(shop,"pdd");
        json_t *row=json_pack("{s:s,s:s,s:I,s:I,s:I,s:b,s:b}",
               "date",date,"posted",posted,usd?"usd":"cny",(json_int_t)amount,
               "byn",(json_int_t)byn_amount,"fee",(json_int_t)fee,
               "retail",!strcmp(words[operation],"Retail"),"pdd",pdd);
        if(row&&shop&&!pdd&&json_object_set_new(row,"market",json_string(shop))){
            json_decref(row);rc=500;goto reject;
        }
        if(!row||json_array_append_new(rows,row)){rc=500;goto reject;}
    }
    if(!byn||want_account)goto reject;
    *result=json_pack("{s:o,s:i}","rows",rows,"skipped",skipped);
    return *result?200:500;
reject:
    json_decref(rows);
    return rc;
}

#ifdef _WIN32
#include "pdf-windows.h"
#else
// PDF bytes and extracted text live only in anonymous memory-backed descriptors.
// No shell, user-supplied path, log of transaction lines or SQLite write.
static int extract(int input,int output){
    pid_t pid=fork();
    if(pid<0)return 503;
    if(pid==0){
        alarm(7);
        struct rlimit mem={384*1024*1024,384*1024*1024},sz={4*1024*1024,4*1024*1024};
        struct rlimit cpu={5,5};
        if(setrlimit(RLIMIT_AS,&mem)||setrlimit(RLIMIT_FSIZE,&sz)||setrlimit(RLIMIT_CPU,&cpu))_exit(125);
        int devnull=open("/dev/null",O_WRONLY);
        if(dup2(input,0)<0||dup2(output,1)<0||dup2(devnull,2)<0)_exit(125);
        close_range(3,~0u,0);
        execl("/usr/bin/pdftotext","pdftotext","-layout","-nopgbrk","-enc","UTF-8","-","-",(char *)NULL);
        _exit(127);
    }
    int status=0;
#if defined(CARGO_SERVER_TIMING) && defined(__linux__)
    // wait4 attributes resource use to this child, even during concurrent
    // reads. Keep the CPU counters separate from elapsed parent wait time.
    struct rusage usage;
    double start=profile_milliseconds();
    while(wait4(pid,&status,0,&usage)<0)if(errno!=EINTR)return 500;
    int code=WIFEXITED(status)?WEXITSTATUS(status):-WTERMSIG(status);
    profile_process("pdftotext",start,__FILE__,__LINE__,__func__,pid,code,&usage);
#else
    while(waitpid(pid,&status,0)<0)if(errno!=EINTR)return 500;
#endif
    if(WIFEXITED(status)&&WEXITSTATUS(status)==127)return 503;
    return WIFEXITED(status)&&WEXITSTATUS(status)==0?200:422;
}
int cny_preview(const void *pdf,size_t n,json_t **result){
    *result=NULL;
    if(!pdf||n<5||memcmp(pdf,"%PDF-",5))return 422;
    if(n>4*1024*1024)return 413;
    int in=memfd_create("input",MFD_CLOEXEC),out=memfd_create("text",MFD_CLOEXEC);
    int status=500;
    if(in<0||out<0||write(in,pdf,n)!=(ssize_t)n||lseek(in,0,SEEK_SET)<0)goto finish;
    PROFILE_PHASE(extract,status=extract(in,out));
    if(status!=200)goto finish;
    off_t size=lseek(out,0,SEEK_END);
    if(size<1||size>=4*1024*1024){status=422;goto finish;}
    char *text=malloc((size_t)size+1);
    if(!text){status=500;goto finish;}
    if(pread(out,text,(size_t)size,0)!=size)status=500;
    else{
        text[size]=0;
        PROFILE_PHASE(cny_parse,status=cny_parse(text,result));
    }
    free(text);
finish:
    if(in>=0)close(in);
    if(out>=0)close(out);
    return status;
}
#endif
