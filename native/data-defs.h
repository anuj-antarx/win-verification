#pragma once
#include <vector>

struct Distribution {
    std::vector<double> prob;
    std::vector<double> support;
    double              resolution;
};
