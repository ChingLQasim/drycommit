plugins {
    `java-library`
}

dependencies {
    api(project(":drycommit-core-kt"))
    implementation("com.github.jsqlparser:jsqlparser:5.4")

    testImplementation("com.h2database:h2:2.6.260")
    testImplementation("org.junit.jupiter:junit-jupiter:6.1.3")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}
