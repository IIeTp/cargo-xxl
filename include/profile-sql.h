#ifndef CARGO_PROFILE_SQL_H
#define CARGO_PROFILE_SQL_H
#include <string.h>

// Only used for our embedded SQL files, which use line comments.
static inline const char *sql_start(const char *sql){
    for(;;){
        sql+=strspn(sql," \t\r\n");
        if(strncmp(sql,"--",2))return sql;
        sql+=strcspn(sql,"\n");
    }
}
static inline int source_line(const char *begin,const char *position){
    int line=1;
    for(;begin<position;begin++)line+=*begin=='\n';
    return line;
}
#endif
